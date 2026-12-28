import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { errText, log } from "./log.js";

export interface AsrConfig {
	cmd?: string;
	url?: string;
	apiKey?: string;
	model: string;
	lang?: string;
	timeoutSec: number;
	ffmpegBin: string;
}

export interface Transcriber {
	transcribe(file: string): Promise<string>;
}

interface CommandResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	spawnError?: string;
}

export interface AsrDeps {
	runShell?: (command: string, timeoutMs: number) => Promise<CommandResult>;
	runFfmpeg?: (input: string, output: string, timeoutMs: number) => Promise<CommandResult>;
	fetchImpl?: typeof fetch;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function runProcess(bin: string, args: string[], timeoutMs: number): Promise<CommandResult> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timedOut = false;
		let child: ChildProcess;
		try {
			child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: errText(error) });
			return;
		}
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		const finish = (result: CommandResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			finish({ code: null, stdout, stderr, timedOut, spawnError: errText(error) });
		});
		child.on("close", (code) => {
			finish({ code, stdout, stderr, timedOut });
		});
	});
}

function defaultRunShell(command: string, timeoutMs: number): Promise<CommandResult> {
	return runProcess("sh", ["-c", command], timeoutMs);
}

function contentTypeOf(file: string): string {
	const ext = path.extname(file).toLowerCase();
	switch (ext) {
		case ".mp3":
			return "audio/mpeg";
		case ".wav":
			return "audio/wav";
		case ".m4a":
			return "audio/mp4";
		case ".opus":
			return "audio/opus";
		case ".ogg":
		default:
			return "audio/ogg";
	}
}

/** 两者都未配置时返回 undefined。 */
export function createTranscriber(cfg: AsrConfig, deps: AsrDeps = {}): Transcriber | undefined {
	const cmd = cfg.cmd?.trim() || undefined;
	const url = cfg.url?.trim() || undefined;
	if (!cmd && !url) return undefined;
	const runShell = deps.runShell ?? defaultRunShell;
	const runFfmpeg =
		deps.runFfmpeg ??
		((input: string, output: string, timeoutMs: number) =>
			runProcess(cfg.ffmpegBin, ["-y", "-i", input, "-ar", "16000", "-ac", "1", output], timeoutMs));
	const fetchImpl = deps.fetchImpl ?? fetch;
	const timeoutMs = Math.max(1, cfg.timeoutSec) * 1000;

	async function transcribeLocal(file: string): Promise<string> {
		let input = file;
		let tmpDir: string | undefined;
		try {
			if (path.extname(file).toLowerCase() !== ".wav") {
				tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-asr-"));
				const wav = path.join(tmpDir, "input.wav");
				const result = await runFfmpeg(file, wav, timeoutMs);
				if (result.code === 0 && fs.existsSync(wav)) {
					input = wav;
				} else {
					const reason = result.spawnError ?? (result.stderr.trim().slice(0, 200) || `code=${result.code}`);
					log.warn(`[asr] ffmpeg 转码失败（${reason}），直接把原文件交给命令`);
				}
			}
			const quoted = shellQuote(input);
			const template = cmd!;
			const command = template.includes("{input}")
				? template.split("{input}").join(quoted)
				: `${template} ${quoted}`;
			const result = await runShell(command, timeoutMs);
			if (result.timedOut) throw new Error(`转写命令超时（${cfg.timeoutSec}s）`);
			if (result.spawnError) throw new Error(`转写命令启动失败: ${result.spawnError}`);
			if (result.code !== 0) {
				throw new Error(`转写命令退出码 ${result.code}: ${result.stderr.trim().slice(0, 200)}`);
			}
			const text = result.stdout.trim();
			if (!text) throw new Error("转写命令没有输出文字");
			return text;
		} finally {
			if (tmpDir) {
				try {
					fs.rmSync(tmpDir, { recursive: true, force: true });
				} catch {
					/* ignore */
				}
			}
		}
	}

	async function transcribeHttp(file: string): Promise<string> {
		const buffer = fs.readFileSync(file);
		const form = new FormData();
		form.append("file", new Blob([buffer], { type: contentTypeOf(file) }), path.basename(file));
		form.append("model", cfg.model);
		if (cfg.lang) form.append("language", cfg.lang);
		const headers: Record<string, string> = {};
		if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
		let response: Response;
		try {
			response = await fetchImpl(url!, {
				method: "POST",
				headers,
				body: form,
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			throw new Error(`转写请求失败: ${errText(error)}`);
		}
		const body = await response.text();
		if (!response.ok) {
			throw new Error(`转写接口返回 ${response.status}: ${body.trim().slice(0, 200)}`);
		}
		let parsed: any;
		try {
			parsed = JSON.parse(body);
		} catch {
			throw new Error(`转写接口响应不是 JSON: ${body.trim().slice(0, 200)}`);
		}
		const text = typeof parsed?.text === "string" ? parsed.text.trim() : "";
		if (!text) throw new Error("转写接口没有返回文字");
		return text;
	}

	return {
		async transcribe(file: string): Promise<string> {
			const errors: string[] = [];
			if (cmd) {
				try {
					return await transcribeLocal(file);
				} catch (error) {
					errors.push(`本地命令: ${errText(error)}`);
					if (!url) throw new Error(errors.join("；"));
					log.warn(`[asr] 本地转写失败，尝试 HTTP: ${errText(error)}`);
				}
			}
			if (url) {
				try {
					return await transcribeHttp(file);
				} catch (error) {
					errors.push(`HTTP: ${errText(error)}`);
				}
			}
			throw new Error(errors.join("；") || "未配置语音转写");
		},
	};
}
