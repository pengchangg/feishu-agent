const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: Level): void {
	threshold = LEVELS[level] ?? LEVELS.info;
}

function emit(level: Level, args: unknown[]): void {
	if (LEVELS[level] < threshold) return;
	const ts = new Date().toISOString();
	const line = args
		.map((a) => (typeof a === "string" ? a : a instanceof Error ? `${a.name}: ${a.message}` : JSON.stringify(a)))
		.join(" ");
	const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
	stream.write(`${ts} ${level.toUpperCase().padEnd(5)} ${line}\n`);
}

export const log = {
	debug: (...a: unknown[]) => emit("debug", a),
	info: (...a: unknown[]) => emit("info", a),
	warn: (...a: unknown[]) => emit("warn", a),
	error: (...a: unknown[]) => emit("error", a),
};

export function errText(e: unknown): string {
	if (e instanceof Error) return `${e.name}: ${e.message}`;
	return String(e);
}
