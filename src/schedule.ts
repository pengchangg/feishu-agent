import fs from "node:fs";
import path from "node:path";
import { nextRunAt, parseCron } from "./cron.js";
import { errText, log } from "./log.js";

export interface ScheduleAnchor {
	replyTo: string;
	replyInThread: true;
}

export interface ScheduleEntry {
	id: string;
	cron: string;
	prompt: string;
	chatId: string;
	anchor?: ScheduleAnchor;
	enabled: boolean;
	createdAt: number;
	lastRunAt?: number;
	lastStatus?: string;
}

export type ScheduleStatus = "queued" | "missed";

export class ScheduleStore {
	private entries: ScheduleEntry[] = [];

	constructor(private readonly file: string) {
		this.entries = this.read();
	}

	private read(): ScheduleEntry[] {
		try {
			if (!fs.existsSync(this.file)) return [];
			const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
			if (!Array.isArray(parsed)) return [];
			const entries: ScheduleEntry[] = [];
			for (const raw of parsed) {
				if (!raw || typeof raw !== "object") continue;
				if (typeof raw.id !== "string" || typeof raw.cron !== "string" || typeof raw.prompt !== "string") continue;
				if (typeof raw.chatId !== "string") continue;
				const entry: ScheduleEntry = {
					id: raw.id,
					cron: raw.cron,
					prompt: raw.prompt,
					chatId: raw.chatId,
					enabled: raw.enabled !== false,
					createdAt: typeof raw.createdAt === "number" ? raw.createdAt : Date.now(),
				};
				if (raw.anchor && typeof raw.anchor.replyTo === "string") {
					entry.anchor = { replyTo: raw.anchor.replyTo, replyInThread: true };
				}
				if (typeof raw.lastRunAt === "number") entry.lastRunAt = raw.lastRunAt;
				if (typeof raw.lastStatus === "string") entry.lastStatus = raw.lastStatus;
				entries.push(entry);
			}
			return entries;
		} catch (error) {
			log.warn(`[schedule] 读取 ${this.file} 失败，按空列表处理: ${errText(error)}`);
			return [];
		}
	}

	private persist(): void {
		if (!this.file) return;
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			const tmp = `${this.file}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, `${JSON.stringify(this.entries, null, 2)}\n`, "utf8");
			fs.renameSync(tmp, this.file);
		} catch (error) {
			log.warn(`[schedule] 写入 ${this.file} 失败: ${errText(error)}`);
		}
	}

	list(): ScheduleEntry[] {
		return this.entries.map((entry) => ({ ...entry, anchor: entry.anchor ? { ...entry.anchor } : undefined }));
	}

	get(id: string): ScheduleEntry | undefined {
		return this.entries.find((entry) => entry.id === id);
	}

	add(input: { cron: string; prompt: string; chatId: string; anchor?: ScheduleAnchor }): ScheduleEntry {
		parseCron(input.cron);
		let id = "";
		do {
			id = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
		} while (this.entries.some((entry) => entry.id === id));
		const entry: ScheduleEntry = {
			id,
			cron: input.cron,
			prompt: input.prompt,
			chatId: input.chatId,
			anchor: input.anchor ? { ...input.anchor } : undefined,
			enabled: true,
			createdAt: Date.now(),
		};
		this.entries.push(entry);
		this.persist();
		return { ...entry };
	}

	remove(id: string): boolean {
		const before = this.entries.length;
		this.entries = this.entries.filter((entry) => entry.id !== id);
		if (this.entries.length === before) return false;
		this.persist();
		return true;
	}

	setEnabled(id: string, enabled: boolean): boolean {
		const entry = this.get(id);
		if (!entry) return false;
		entry.enabled = enabled;
		this.persist();
		return true;
	}

	markRun(id: string, at: number, status: ScheduleStatus): boolean {
		const entry = this.get(id);
		if (!entry) return false;
		entry.lastRunAt = at;
		entry.lastStatus = status;
		this.persist();
		return true;
	}
}

export interface ScheduleRunnerDeps {
	store: ScheduleStore;
	enqueue: (entry: ScheduleEntry) => void;
	tickMs?: number;
	graceMs?: number;
	now?: () => number;
}

export class ScheduleRunner {
	private timer?: NodeJS.Timeout;
	private running = false;

	constructor(private readonly deps: ScheduleRunnerDeps) {}

	start(): void {
		if (this.timer) return;
		const tickMs = Math.max(1000, this.deps.tickMs ?? 30_000);
		this.timer = setInterval(() => void this.tick(), tickMs);
		this.timer.unref?.();
		void this.tick();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	async tick(): Promise<void> {
		if (this.running) return;
		this.running = true;
		try {
			const now = (this.deps.now ?? Date.now)();
			const graceMs = this.deps.graceMs ?? 300_000;
			for (const entry of this.deps.store.list()) {
				if (!entry.enabled) continue;
				let next: number | undefined;
				try {
					next = nextRunAt(entry.cron, entry.lastRunAt ?? entry.createdAt);
				} catch (error) {
					log.warn(`[schedule] 任务 ${entry.id} 的 cron 非法，跳过: ${errText(error)}`);
					continue;
				}
				if (next === undefined || next > now) continue;
				if (now - next > graceMs) {
					this.deps.store.markRun(entry.id, now, "missed");
					log.warn(`[schedule] 任务 ${entry.id} 错过触发（超过宽限 ${Math.round(graceMs / 1000)}s），跳过`);
					continue;
				}
				this.deps.store.markRun(entry.id, now, "queued");
				try {
					this.deps.enqueue(entry);
				} catch (error) {
					log.warn(`[schedule] 任务 ${entry.id} 入队失败: ${errText(error)}`);
				}
			}
		} finally {
			this.running = false;
		}
	}
}
