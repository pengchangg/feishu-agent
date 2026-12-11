import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 极简 .env 解析：KEY=VALUE、# 注释、可选引号，不覆盖已存在的环境变量。 */
function loadDotenv(file: string): void {
	if (!fs.existsSync(file)) return;
	const raw = fs.readFileSync(file, "utf8");
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
		if (!m) continue;
		const key = m[1]!;
		let value = m[2]!;
		if (
			(value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
			(value.startsWith("'") && value.endsWith("'") && value.length >= 2)
		) {
			value = value.slice(1, -1);
		}
		if (process.env[key] === undefined) process.env[key] = value;
	}
}

const envFile = process.env.FEISHU_AGENT_ENV ?? path.join(process.cwd(), ".env");
loadDotenv(envFile);

function required(name: string): string {
	const v = process.env[name];
	if (!v || v.trim() === "") {
		console.error(`[config] 缺少必需的环境变量 ${name}（检查 ${envFile}）`);
		process.exit(1);
	}
	return v.trim();
}

function optional(name: string): string | undefined {
	const v = process.env[name];
	return v && v.trim() !== "" ? v.trim() : undefined;
}

function list(name: string): string[] {
	const v = optional(name);
	if (!v) return [];
	return v
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

/** 枚举型配置：认不出来就回落到默认值，并提示可选值。 */
function choice<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
	const v = optional(name)?.toLowerCase();
	if (!v) return fallback;
	if ((allowed as readonly string[]).includes(v)) return v as T;
	console.warn(`[config] ${name}=${v} 不认识，按 ${fallback} 处理（可选：${allowed.join(" / ")}）`);
	return fallback;
}

const ownerOpenIds = list("OWNER_OPEN_IDS");
/** 白名单为空时进入「首次配置模式」：只回复发送者的 open_id，不执行任何任务。 */
const probeMode = ownerOpenIds.length === 0;
if (probeMode) {
	console.warn("[config] OWNER_OPEN_IDS 为空：进入首次配置模式（只回 open_id，不执行任务）");
}

const piCwd = optional("AGENT_CWD") ?? path.join(os.homedir(), "Development");

export const config = {
	envFile,
	probeMode,
	feishu: {
		appId: required("FEISHU_APP_ID"),
		appSecret: required("FEISHU_APP_SECRET"),
		domain: optional("FEISHU_DOMAIN") ?? "feishu",
		ownerOpenIds,
		groupAllowlist: list("FEISHU_GROUP_ALLOWLIST"),
		/** 群消息的 @ 规则：thread = 话题里免 @（默认）；always = 所有群消息都要 @。 */
		groupMention: choice("FEISHU_GROUP_MENTION", ["thread", "always"] as const, "thread"),
		/** 收发图片/文件的总开关（off 时不注入系统提示、不下载、不解析 MEDIA:）。 */
		media: choice("FEISHU_MEDIA", ["on", "off"] as const, "on") === "on",
		/** 入站附件的落盘目录。 */
		inboxDir:
			optional("FEISHU_INBOX_DIR") ?? path.join(os.homedir(), ".local/state/feishu-agent/inbox"),
		/** 启动时清理早于 N 天的附件目录。 */
		inboxKeepDays: Number(optional("FEISHU_INBOX_KEEP_DAYS") ?? 7),
	},
	pi: {
		bin: optional("AGENT_PI_BIN") ?? "pi",
		cwd: piCwd,
		sessionDir: optional("AGENT_SESSION_DIR") ?? path.join(os.homedir(), ".local/state/feishu-agent/sessions"),
		model: optional("AGENT_MODEL"),
		thinking: optional("AGENT_THINKING"),
		extraArgs: (optional("AGENT_PI_ARGS") ?? "").split(/\s+/).filter(Boolean),
		guardExtension: path.resolve(import.meta.dirname, "../pi-extension/guard.ts"),
		guardTimeoutSec: Number(optional("GUARD_TIMEOUT_SEC") ?? 300),
		guardAllowRoots: (optional("GUARD_ALLOW_ROOTS") ?? piCwd).split(":").filter(Boolean),
		/** 追加到系统提示里的媒体约定（仅 FEISHU_MEDIA=on 时生效）。 */
		mediaPrompt: path.resolve(import.meta.dirname, "../prompts/media.md"),
	},
	poll: {
		/** 补漏轮询间隔；设 0 关掉（飞书事件偶尔不推，关掉就只剩事件路径）。 */
		intervalMs: Number(optional("FEISHU_POLL_MS") ?? 15000),
		/** 要轮询的会话记录，落盘后重启还记得。 */
		stateFile:
			optional("FEISHU_CHATS_FILE") ?? path.join(os.homedir(), ".local/state/feishu-agent/chats.json"),
		/** 预置会话：`oc_xxx` 或 `oc_xxx:p2p` / `oc_xxx:group`，逗号分隔。 */
		seed: list("FEISHU_POLL_CHATS"),
	},
	logLevel: (optional("LOG_LEVEL") ?? "info") as "debug" | "info" | "warn" | "error",
} as const;

export type Config = typeof config;
