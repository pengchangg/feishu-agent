import fs from "node:fs";
import path from "node:path";
import { errText, log } from "./log.js";

export interface SessionInfo {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	snippet?: string;
	mtimeMs: number;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block: any) => (block && block.type === "text" ? String(block.text ?? "") : ""))
		.filter(Boolean)
		.join("\n");
}

function summarize(text: string): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean;
}

/** 只读需要的前几十 KB，避免把大 session 整个读进内存。 */
function parseSessionFile(file: string): SessionInfo | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		log.debug(`[sessions] 读取 ${file} 失败: ${errText(error)}`);
		return undefined;
	}
	let id = "";
	let cwd = "";
	let name: string | undefined;
	let snippet: string | undefined;
	let mtimeMs = 0;
	try {
		mtimeMs = fs.statSync(file).mtimeMs;
	} catch {
		mtimeMs = Date.now();
	}
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type === "session") {
			id = String(entry.id ?? "");
			cwd = String(entry.cwd ?? "");
			if (typeof entry.timestamp === "string") {
				const t = Date.parse(entry.timestamp);
				if (!Number.isNaN(t)) mtimeMs = Math.max(mtimeMs, t);
			}
		} else if (entry?.type === "session_info") {
			if (typeof entry.name === "string" && entry.name.trim()) name = entry.name.trim();
		} else if (!snippet && entry?.type === "message") {
			const msg = entry.message ?? entry;
			const role = msg?.role ?? entry?.role;
			if (role === "user") {
				const text = textOf(msg?.content ?? entry?.content);
				if (text.trim()) snippet = summarize(text);
			}
		}
		if (id && cwd && snippet) {
			// 继续读完以拿到可能更靠后的 session_info 名称
		}
	}
	if (!id || !cwd) return undefined;
	return { path: file, id, cwd, name, snippet, mtimeMs };
}

/** 递归扫描 sessionDir 下的 jsonl，按 mtime 倒序返回。 */
export function scanSessions(dir: string): SessionInfo[] {
	const result: SessionInfo[] = [];
	const walk = (current: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const info = parseSessionFile(full);
				if (info) result.push(info);
			}
		}
	};
	walk(dir);
	result.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return result;
}

export function listSessions(dir: string, opts: { cwd?: string; limit?: number } = {}): SessionInfo[] {
	const cwd = opts.cwd ? path.resolve(opts.cwd) : undefined;
	const all = scanSessions(dir).filter((s) => !cwd || path.resolve(s.cwd) === cwd);
	return all.slice(0, opts.limit ?? 10);
}

export function latestSession(dir: string, cwd: string): SessionInfo | undefined {
	return listSessions(dir, { cwd, limit: 1 })[0];
}

/** 支持列表序号（从 1 开始）、id 前缀、完整路径。 */
export function findSession(sessions: readonly SessionInfo[], ref: string): SessionInfo | undefined {
	const trimmed = ref.trim();
	if (!trimmed) return undefined;
	if (/^\d+$/.test(trimmed)) {
		const idx = Number(trimmed) - 1;
		return sessions[idx];
	}
	if (trimmed.includes("/") || trimmed.endsWith(".jsonl")) {
		const resolved = path.resolve(trimmed);
		return sessions.find((s) => path.resolve(s.path) === resolved) ?? (fs.existsSync(resolved) ? parseSessionFile(resolved) : undefined);
	}
	const matches = sessions.filter((s) => s.id === trimmed || s.id.startsWith(trimmed));
	return matches[0];
}
