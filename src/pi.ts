import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { Config } from "./config.js";
import { errText, log } from "./log.js";
import { RuntimeStore } from "./runtime.js";
import { latestSession } from "./sessions.js";

export interface UiRequest {
	id: string;
	method: string;
	title?: string;
	message?: string;
	options?: string[];
	prefill?: string;
	placeholder?: string;
	timeout?: number;
	notifyType?: "info" | "warning" | "error";
}

export interface ToolActivity {
	toolName: string;
	summary: string;
	at: number;
}

export interface RunHandlers {
	onDelta?: (delta: string) => void;
	onToolStart?: (activity: ToolActivity) => void;
	onToolEnd?: (toolName: string, isError: boolean) => void;
	onNotice?: (text: string) => void;
}

export interface RunResult {
	handled: boolean;
	aborted: boolean;
	text: string;
	toolCalls: number;
	errors: string[];
	durationMs: number;
}

/** Bridge 需要的最小 pi 能力（抽出来方便用假 pi 跑测试）。 */
export interface PiLike {
	readonly isBusy: boolean;
	on(event: string, listener: (payload: any) => void): unknown;
	run(message: string, handlers?: RunHandlers): Promise<RunResult>;
	abort(): Promise<void>;
	newSession(): Promise<void>;
	getState(): Promise<any>;
	respondUi(id: string, payload: Record<string, unknown>): void;
	switchSession(sessionPath: string): Promise<void>;
	setModel(provider: string, modelId: string): Promise<any>;
	getAvailableModels(): Promise<any[]>;
	setThinkingLevel(level: string): Promise<any>;
	getAvailableThinkingLevels(): Promise<string[]>;
	restart(opts?: { cwd?: string; sessionFile?: string }): Promise<void>;
}

interface PendingCommand {
	resolve: (value: any) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

const CMD_TIMEOUT_MS = 30_000;
const PROMPT_TIMEOUT_MS = 300_000;
const MAX_RESTART_DELAY_MS = 30_000;

function extractText(message: any): string {
	if (!message) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block: any) => (block && block.type === "text" ? String(block.text ?? "") : ""))
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

/**
 * 只管一件事：把 `pi --mode rpc` 当成一个可重启的长连接子进程来用。
 * 协议见 pi 文档 docs/rpc.md（stdin 命令 + stdout JSONL 事件/响应）。
 */
export class PiRpc extends EventEmitter {
	private child?: ChildProcessWithoutNullStreams;
	private decoder = new StringDecoder("utf8");
	private buffer = "";
	private readonly pending = new Map<string, PendingCommand>();
	private counter = 0;
	private writeChain: Promise<void> = Promise.resolve();
	private closing = false;
	private restartAttempts = 0;
	private restartTimer?: NodeJS.Timeout;
	private idleResolve?: () => void;
	private idlePromise?: Promise<void>;
	private active = false;
	private starting?: Promise<void>;
	private sessionFile?: string;
	private currentCwd: string;
	private model?: string;
	private thinking?: string;
	private readonly runtime: RuntimeStore;

	constructor(
		private readonly cfg: Config,
		runtime?: RuntimeStore,
	) {
		super();
		this.runtime = runtime ?? new RuntimeStore(cfg.pi.stateFile ?? "");
		const saved = this.runtime.load();
		this.currentCwd = saved.cwd ?? cfg.pi.cwd;
		this.model = saved.model;
		this.thinking = saved.thinking;
		if (cfg.pi.resume !== false) {
			const savedSession = saved.sessionFile && fs.existsSync(saved.sessionFile) ? saved.sessionFile : undefined;
			this.sessionFile = savedSession ?? latestSession(cfg.pi.sessionDir, this.currentCwd)?.path;
		}
		this.setMaxListeners(50);
	}

	get isRunning(): boolean {
		return !!this.child && !this.child.killed;
	}

	get isBusy(): boolean {
		return this.active;
	}

	get currentSessionFile(): string | undefined {
		return this.sessionFile;
	}

	async start(): Promise<void> {
		if (this.starting) return this.starting;
		this.starting = (async () => {
			const restoring = this.sessionFile;
			try {
				await this.spawnOnce();
			} catch (error) {
				if (!restoring) throw error;
				log.warn(`[pi] 恢复会话 ${restoring} 失败（${errText(error)}），去掉 --session 重试一次`);
				this.sessionFile = undefined;
				await this.spawnOnce();
			}
			this.restartAttempts = 0;
			log.info(`[pi] RPC 就绪（cwd=${this.currentCwd}${this.sessionFile ? `，session=${this.sessionFile}` : ""}）`);
			this.emit("up");
		})();
		try {
			await this.starting;
		} finally {
			this.starting = undefined;
		}
	}

	private async spawnOnce(): Promise<void> {
		const args = [
			"--mode",
			"rpc",
			"--name",
			"feishu",
			"--session-dir",
			this.cfg.pi.sessionDir,
			"--extension",
			this.cfg.pi.guardExtension,
		];
		if (this.sessionFile) args.push("--session", this.sessionFile);
		const model = this.model ?? this.cfg.pi.model;
		const thinking = this.thinking ?? this.cfg.pi.thinking;
		if (model) args.push("--model", model);
		if (thinking) args.push("--thinking", thinking);
		// 把「要发文件就写 MEDIA:/路径」的约定塞进系统提示（附在主提示后面，不动用户自己的配置）。
		if (this.cfg.feishu.media) {
			if (fs.existsSync(this.cfg.pi.mediaPrompt)) {
				args.push("--append-system-prompt", this.cfg.pi.mediaPrompt);
			} else {
				log.warn(`[pi] 找不到媒体协议提示 ${this.cfg.pi.mediaPrompt}，MEDIA: 标记只能靠模型自觉`);
			}
		}
		args.push(...this.cfg.pi.extraArgs);

		log.info(`[pi] spawn: ${this.cfg.pi.bin} ${args.join(" ")} (cwd=${this.currentCwd})`);
		const child = spawn(this.cfg.pi.bin, args, {
			cwd: this.currentCwd,
			env: buildChildEnv(this.cfg.pi.guardTimeoutSec, this.cfg.pi.guardAllowRoots),
			stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;

		this.child = child;
		child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8").trimEnd();
			if (!text) return;
			// pi 的致命错误（网络/TLS/鉴权）只出现在 stderr，info 级别也得能看见
			if (/\b(error|failed|unable to|refused|ECONN|UNABLE_TO)\b/i.test(text)) log.warn(`[pi:stderr] ${text}`);
			else log.debug(`[pi:stderr] ${text}`);
		});
		child.on("error", (error) => {
			log.error(`[pi] spawn 失败: ${errText(error)}`);
		});
		child.on("close", (code, signal) => {
			if (this.child !== child) return;
			this.onClose(code, signal);
		});

		// 用 get_state 探测进程是否真的活着（并预热 token）
		try {
			const state = await this.command({ type: "get_state" }, 60_000);
			this.trackState(state);
		} catch (error) {
			log.error(`[pi] 启动握手失败: ${errText(error)}`);
			if (this.child === child) this.child = undefined;
			child.kill("SIGKILL");
			throw error;
		}
	}

	private trackState(state: any): void {
		if (state && typeof state.sessionFile === "string" && state.sessionFile.trim()) {
			if (state.sessionFile !== this.sessionFile) {
				this.sessionFile = state.sessionFile;
				this.runtime.update({ sessionFile: state.sessionFile });
			}
		}
	}

	async stop(): Promise<void> {
		this.closing = true;
		clearTimeout(this.restartTimer);
		const child = this.child;
		if (!child) return;
		this.child = undefined;
		try {
			child.stdin.end();
		} catch {
			/* ignore */
		}
		child.kill("SIGTERM");
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolve();
			}, 15_000);
			child.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	private onClose(code: number | null, signal: NodeJS.Signals | null): void {
		const wasActive = this.active;
		this.active = false;
		this.resolveIdle();
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error("pi 进程已退出"));
		}
		this.pending.clear();
		this.child = undefined;
		if (this.closing) {
			log.info(`[pi] 已退出 (code=${code}, signal=${signal})`);
			return;
		}
		log.error(`[pi] 意外退出 (code=${code}, signal=${signal})，${wasActive ? "当前任务已中断，" : ""}准备重启`);
		if (this.cfg.pi.resume === false) this.sessionFile = undefined;
		this.emit("down", { code, signal, wasActive });
		this.scheduleRestart();
	}

	private scheduleRestart(): void {
		const delay = Math.min(1000 * 2 ** this.restartAttempts, MAX_RESTART_DELAY_MS);
		this.restartAttempts += 1;
		log.info(`[pi] ${Math.round(delay / 1000)}s 后重启（第 ${this.restartAttempts} 次）`);
		clearTimeout(this.restartTimer);
		this.restartTimer = setTimeout(() => {
			void this.start().catch((error) => {
				log.error(`[pi] 重启失败: ${errText(error)}`);
			});
		}, delay);
	}

	private onStdout(chunk: Buffer): void {
		this.buffer += this.decoder.write(chunk);
		for (;;) {
			const idx = this.buffer.indexOf("\n");
			if (idx < 0) break;
			let line = this.buffer.slice(0, idx);
			this.buffer = this.buffer.slice(idx + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			let record: any;
			try {
				record = JSON.parse(line);
			} catch {
				log.warn(`[pi] 无法解析的输出行: ${line.slice(0, 200)}`);
				continue;
			}
			this.handleRecord(record);
		}
		if (this.buffer.length > 8_000_000) {
			log.warn("[pi] 缓冲区过大，丢弃半截数据");
			this.buffer = "";
		}
	}

	private handleRecord(record: any): void {
		if (record?.type === "response") {
			const pending = record.id ? this.pending.get(record.id) : undefined;
			if (!pending) return;
			this.pending.delete(record.id);
			clearTimeout(pending.timer);
			if (record.success) pending.resolve(record.data ?? null);
			else pending.reject(new Error(record.error ?? "未知错误"));
			return;
		}

		if (record?.type === "extension_ui_request") {
			this.emit("ui_request", record as UiRequest);
			return;
		}

		if (record?.type === "agent_start") {
			this.active = true;
			if (!this.idlePromise) this.idlePromise = new Promise((resolve) => (this.idleResolve = resolve));
		} else if (record?.type === "agent_settled") {
			this.active = false;
		}

		if (record?.type === "extension_error") {
			log.warn(`[pi] 扩展报错 ${record.extensionPath} ${record.event}: ${record.error}`);
		}

		this.emit("event", record);

		if (record?.type === "agent_settled") this.resolveIdle();
	}

	private resolveIdle(): void {
		this.idleResolve?.();
		this.idleResolve = undefined;
		this.idlePromise = undefined;
	}

	async waitForIdle(): Promise<void> {
		if (!this.active) return;
		await this.idlePromise;
	}

	private write(record: unknown): Promise<void> {
		const child = this.child;
		if (!child) return Promise.reject(new Error("pi 进程未运行"));
		const payload = `${JSON.stringify(record)}\n`;
		this.writeChain = this.writeChain.then(
			() =>
				new Promise<void>((resolve, reject) => {
					child.stdin.write(payload, (error) => (error ? reject(error) : resolve()));
				}),
		);
		return this.writeChain;
	}

	private async command(cmd: Record<string, unknown>, timeoutMs = CMD_TIMEOUT_MS): Promise<any> {
		const id = `c${++this.counter}`;
		const promise = new Promise<any>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`命令 ${String(cmd.type)} 超时`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
		});
		await this.write({ id, ...cmd });
		return promise;
	}

	async abort(): Promise<void> {
		if (!this.active) return;
		try {
			await this.command({ type: "abort" }, 60_000);
		} catch (error) {
			log.warn(`[pi] abort 失败: ${errText(error)}`);
		}
	}

	async newSession(): Promise<void> {
		await this.command({ type: "new_session" });
		await this.getState().catch(() => undefined);
	}

	async getState(): Promise<any> {
		const state = await this.command({ type: "get_state" });
		this.trackState(state);
		return state;
	}

	async switchSession(sessionPath: string): Promise<void> {
		await this.command({ type: "switch_session", sessionPath }, 60_000);
		this.sessionFile = sessionPath;
		await this.getState().catch(() => undefined);
	}

	async setModel(provider: string, modelId: string): Promise<any> {
		const result = await this.command({ type: "set_model", provider, modelId });
		this.model = `${provider}/${modelId}`;
		this.runtime.update({ model: this.model });
		return result;
	}

	async getAvailableModels(): Promise<any[]> {
		const data = await this.command({ type: "get_available_models" });
		return Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
	}

	async setThinkingLevel(level: string): Promise<any> {
		const result = await this.command({ type: "set_thinking_level", level });
		this.thinking = level;
		this.runtime.update({ thinking: level });
		return result;
	}

	async getAvailableThinkingLevels(): Promise<string[]> {
		const data = await this.command({ type: "get_available_thinking_levels" });
		const levels = Array.isArray(data?.levels) ? data.levels : Array.isArray(data) ? data : [];
		return levels.map((level: unknown) => String(level));
	}

	/** 主动重启（换 cwd / 会话），不走崩溃退避。 */
	async restart(opts: { cwd?: string; sessionFile?: string } = {}): Promise<void> {
		if (opts.cwd !== undefined) {
			this.currentCwd = opts.cwd;
			this.runtime.update({ cwd: opts.cwd });
		}
		if ("sessionFile" in opts) {
			this.sessionFile = opts.sessionFile;
			this.runtime.update({ sessionFile: opts.sessionFile });
		}
		this.closing = true;
		clearTimeout(this.restartTimer);
		const child = this.child;
		this.child = undefined;
		if (child) {
			try {
				child.stdin.end();
			} catch {
				/* ignore */
			}
			child.kill("SIGTERM");
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					child.kill("SIGKILL");
					resolve();
				}, 5_000);
				child.once("close", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
		this.closing = false;
		this.active = false;
		this.resolveIdle();
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error("pi 正在重启"));
		}
		this.pending.clear();
		this.buffer = "";
		this.decoder = new StringDecoder("utf8");
		this.restartAttempts = 0;
		await this.start();
	}

	/** 回一个 extension_ui_request 的响应。 */
	respondUi(id: string, payload: Record<string, unknown>): void {
		void this.write({ type: "extension_ui_response", id, ...payload }).catch((error) => {
			log.warn(`[ui] 回传响应失败: ${errText(error)}`);
		});
	}

	/**
	 * 跑一轮 prompt 并等到 agent_settled。
	 * 调用方保证串行（Bridge 里有队列），这里只做兜底等待。
	 */
	async run(message: string, handlers: RunHandlers = {}): Promise<RunResult> {
		await this.waitForIdle();

		const startedAt = Date.now();
		let lastText = "";
		let toolCalls = 0;
		const errors: string[] = [];

		const onEvent = (event: any) => {
			switch (event?.type) {
				case "message_update": {
					const update = event.assistantMessageEvent;
					if (update?.type === "text_delta" && typeof update.delta === "string") handlers.onDelta?.(update.delta);
					break;
				}
				case "message_end": {
					const msg = event.message;
					if (msg?.role === "assistant") {
						const text = extractText(msg);
						if (text.trim()) lastText = text;
						if (msg.errorMessage) errors.push(String(msg.errorMessage));
					}
					break;
				}
				case "tool_execution_start": {
					toolCalls += 1;
					handlers.onToolStart?.({
						toolName: String(event.toolName ?? "tool"),
						summary: summarizeTool(event.toolName, event.args),
						at: Date.now(),
					});
					break;
				}
				case "tool_execution_end": {
					handlers.onToolEnd?.(String(event.toolName ?? "tool"), !!event.isError);
					break;
				}
				case "auto_retry_start": {
					handlers.onNotice?.(`模型重试 ${event.attempt}/${event.maxAttempts}：${event.errorMessage}`);
					break;
				}
				case "compaction_start": {
					handlers.onNotice?.("上下文压缩中…");
					break;
				}
				case "extension_error": {
					errors.push(`${event.event}: ${event.error}`);
					break;
				}
				default:
					break;
			}
		};

		const settled = new Promise<{ aborted: boolean }>((resolve) => {
			const listener = (event: any) => {
				if (event?.type === "agent_settled") {
					this.off("event", listener);
					resolve({ aborted: !!event.aborted });
				}
			};
			this.on("event", listener);
		});

		this.on("event", onEvent);
		try {
			const data = await this.command({ type: "prompt", message }, PROMPT_TIMEOUT_MS);
			const disposition = data?.disposition ?? "started";
			if (disposition === "handled") {
				return { handled: true, aborted: false, text: "", toolCalls, errors, durationMs: Date.now() - startedAt };
			}
			const { aborted } = await settled;
			return { handled: false, aborted, text: lastText, toolCalls, errors, durationMs: Date.now() - startedAt };
		} finally {
			this.off("event", onEvent);
		}
	}
}

/**
 * 组子进程环境：把 pi 注入给子进程的 PI_* 变量全部丢掉。
 * 不丢的话，子进程会以为自己是当前会话，抢同一个 session 文件。
 */
function buildChildEnv(guardTimeoutSec: number, guardAllowRoots: readonly string[]): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("PI_")) delete env[key];
	}
	env.GUARD_TIMEOUT_SEC = String(guardTimeoutSec);
	env.GUARD_ALLOW_ROOTS = guardAllowRoots.join(":");
	env.FORCE_COLOR = "0";
	env.NO_COLOR = "1";
	return env;
}

function summarizeTool(toolName: unknown, args: any): string {
	const name = String(toolName ?? "");
	switch (name) {
		case "bash":
			return truncate(String(args?.command ?? ""), 160);
		case "read":
		case "write":
		case "edit":
			return truncate(String(args?.path ?? ""), 160);
		case "glob":
		case "grep":
			return truncate(String(args?.pattern ?? args?.query ?? ""), 160);
		default: {
			try {
				return truncate(JSON.stringify(args ?? {}), 160);
			} catch {
				return "";
			}
		}
	}
}

export function truncate(text: string, max: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
