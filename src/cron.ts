/** 极简 5 字段 cron：分 时 日 月 周（系统本地时区，周 0-7 且 7=周日）。 */

export interface CronSchedule {
	minute: Set<number>;
	hour: Set<number>;
	dayOfMonth: Set<number>;
	month: Set<number>;
	dayOfWeek: Set<number>;
	domRestricted: boolean;
	dowRestricted: boolean;
}

interface FieldSpec {
	name: string;
	min: number;
	max: number;
	normalize?: (value: number) => number;
}

const FIELDS: FieldSpec[] = [
	{ name: "分", min: 0, max: 59 },
	{ name: "时", min: 0, max: 23 },
	{ name: "日", min: 1, max: 31 },
	{ name: "月", min: 1, max: 12 },
	{ name: "周", min: 0, max: 7, normalize: (v) => (v === 7 ? 0 : v) },
];

function parseField(raw: string, spec: FieldSpec): Set<number> {
	const values = new Set<number>();
	for (const part of raw.split(",")) {
		const token = part.trim();
		if (!token) throw new Error(`${spec.name}字段为空`);
		const [rangePart, stepPart, extra] = token.split("/");
		if (extra !== undefined) throw new Error(`${spec.name}字段无法解析: ${token}`);
		let step = 1;
		if (stepPart !== undefined) {
			if (!/^\d+$/.test(stepPart) || Number(stepPart) <= 0) {
				throw new Error(`${spec.name}字段步长非法: ${token}`);
			}
			step = Number(stepPart);
		}
		const range = rangePart ?? "";
		let start: number;
		let end: number;
		if (range === "*") {
			start = spec.min;
			end = spec.max;
		} else if (range.includes("-")) {
			const [a, b, rest] = range.split("-");
			if (rest !== undefined || !/^\d+$/.test(a ?? "") || !/^\d+$/.test(b ?? "")) {
				throw new Error(`${spec.name}字段范围非法: ${token}`);
			}
			start = Number(a);
			end = Number(b);
		} else {
			if (!/^\d+$/.test(range)) throw new Error(`${spec.name}字段不是数字: ${token}`);
			start = Number(range);
			end = stepPart !== undefined ? spec.max : start;
		}
		if (start < spec.min || end > spec.max || start > end) {
			throw new Error(`${spec.name}字段超出范围 ${spec.min}-${spec.max}: ${token}`);
		}
		for (let v = start; v <= end; v += step) {
			values.add(spec.normalize ? spec.normalize(v) : v);
		}
	}
	if (values.size === 0) throw new Error(`${spec.name}字段没有可选值`);
	return values;
}

export function parseCron(expr: string): CronSchedule {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5) throw new Error(`cron 需要 5 个字段（分 时 日 月 周），收到 ${parts.length} 个`);
	const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = parts as [string, string, string, string, string];
	const minute = parseField(minuteRaw, FIELDS[0]!);
	const hour = parseField(hourRaw, FIELDS[1]!);
	const dayOfMonth = parseField(domRaw, FIELDS[2]!);
	const month = parseField(monthRaw, FIELDS[3]!);
	const dayOfWeek = parseField(dowRaw, FIELDS[4]!);
	return {
		minute,
		hour,
		dayOfMonth,
		month,
		dayOfWeek,
		domRestricted: domRaw.trim() !== "*",
		dowRestricted: dowRaw.trim() !== "*",
	};
}

function dayMatches(schedule: CronSchedule, date: Date): boolean {
	if (!schedule.month.has(date.getMonth() + 1)) return false;
	const domOk = schedule.dayOfMonth.has(date.getDate());
	const dowOk = schedule.dayOfWeek.has(date.getDay());
	if (schedule.domRestricted && schedule.dowRestricted) return domOk || dowOk;
	if (schedule.domRestricted) return domOk;
	if (schedule.dowRestricted) return dowOk;
	return true;
}

/** 返回 afterMs 之后（严格大于）的下一次触发时间，找不到返回 undefined。 */
export function nextRunAt(expr: string, afterMs: number): number | undefined {
	const schedule = typeof expr === "string" ? parseCron(expr) : (expr as CronSchedule);
	const hours = [...schedule.hour].sort((a, b) => a - b);
	const minutes = [...schedule.minute].sort((a, b) => a - b);
	const start = new Date(afterMs);
	start.setSeconds(0, 0);
	start.setMinutes(start.getMinutes() + 1);
	const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
	const limit = new Date(start.getFullYear() + 5, start.getMonth(), start.getDate());
	while (cursor <= limit) {
		if (dayMatches(schedule, cursor)) {
			for (const h of hours) {
				for (const m of minutes) {
					const candidate = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), h, m, 0, 0);
					if (candidate.getTime() > afterMs) return candidate.getTime();
				}
			}
		}
		cursor.setDate(cursor.getDate() + 1);
	}
	return undefined;
}
