import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 图片 / 文件的收发（纯函数 + 落盘目录管理，方便单测）。
 *
 * 出站：agent 在最终回复里写 `MEDIA:/绝对路径`，桥接解析后上传成飞书图片/文件消息。
 * 入站：飞书事件里带 `resources`（file_key），桥接下载到 inbox 目录，把**本地路径**塞进 prompt，
 *       pi 的 read 工具本身能读图片，文件则用普通读文件/命令行处理。
 *
 * 大小限制来自开放平台：图片上传 ≤10MB、文件上传 ≤30MB、资源下载 ≤100MB。
 */

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico"]);
const CONTENT_TYPE_EXT: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/bmp": ".bmp",
	"image/x-icon": ".ico",
	"application/pdf": ".pdf",
	"text/plain": ".txt",
	"application/zip": ".zip",
	"application/json": ".json",
	"audio/ogg": ".ogg",
	"audio/opus": ".opus",
	"audio/mpeg": ".mp3",
	"audio/wav": ".wav",
	"audio/x-wav": ".wav",
	"audio/mp4": ".m4a",
};

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 30 * 1024 * 1024;
/** 一轮最多发几个附件，防止模型抽风刷屏。 */
export const MAX_ATTACHMENTS = 5;

export interface MediaRef {
	kind: "image" | "file" | "audio";
	/** 落盘后的绝对路径；下载失败时为空。 */
	path?: string;
	/** 字节数，用于在 prompt 里标一下大小。 */
	size?: number;
	/** 文件名（可能来自飞书消息，也可能从 content-type 猜）。 */
	name?: string;
	/** 下载/保存失败的原因（给日志和 prompt 用）。 */
	error?: string;
	/** 语音转写结果（仅 audio 使用）。 */
	transcript?: string;
	/** 语音转写失败的原因。 */
	transcriptError?: string;
}

/** `~/x` → `/home/you/x`；其它原样返回。 */
export function expandHome(file: string): string {
	if (file === "~") return os.homedir();
	if (file.startsWith("~/")) return path.join(os.homedir(), file.slice(2));
	return file;
}

/** 字节数 → `1.2 MB`，只用于提示，不追求精确。 */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** 按大小/扩展名决定发成图片还是文件；超限就给出原因。 */
export function planAttachment(file: string, size: number): { kind: "image" | "file" } | { error: string } {
	const ext = path.extname(file).toLowerCase();
	if (size <= 0) return { error: "文件是空的" };
	if (size > MAX_FILE_BYTES) return { error: `文件 ${formatBytes(size)} 超过 30MB 上限` };
	if (IMAGE_EXT.has(ext)) {
		// 图片消息更讨喜（聊天框里直接显示），但飞书图片接口只收 10MB，超了就走文件。
		return { kind: size <= MAX_IMAGE_BYTES ? "image" : "file" };
	}
	return { kind: "file" };
}

/** 从一条消息正文里把飞书的 key 占位符清掉（`![image](img_v2_…)` / `<file key=… />`），保留真正的链接。 */
export function stripMediaPlaceholders(text: string): string {
	return text
		.replace(/!\[[^\]]*\]\((?![a-z][a-z0-9+.-]*:\/|\/)[^)]*\)/gi, " ")
		.replace(/<file\b[^>]*\/>/g, " ")
		.replace(/<audio\b[^>]*\/?>/g, " ")
		.replace(/[ \t]+/g, " ")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.join("\n")
		.trim();
}

export interface OutboundPlan {
	/** 去掉 `MEDIA:` 行和本地图片链接后的正文。 */
	text: string;
	/** 要发送的本地路径（已展开 `~`、已去重，最多 MAX_ATTACHMENTS 个）。 */
	paths: string[];
	/** 因为超过上限被丢掉的路径数。 */
	dropped: number;
}

const MEDIA_LINE = /^\s*MEDIA:\s*(.+?)\s*$/i;
const LOCAL_IMAGE = /!\[[^\]]*\]\((\/[^)\s]+)\)/g;

function unquote(value: string): string {
	const trimmed = value.trim().replace(/^[`'"]+|[`'"]+$/g, "").trim();
	return trimmed;
}

/**
 * 解析 agent 最终回复里的附件指令：
 * - 单独一行 `MEDIA:/abs/path`（也认 `MEDIA:~/x.png`）
 * - 指向绝对路径的 Markdown 图片 `![说明](/abs/path.png)`
 * 这些标记会从正文里删掉，由桥接换成真正的图片/文件消息。
 */
export function parseOutbound(text: string, limit = MAX_ATTACHMENTS): OutboundPlan {
	const paths: string[] = [];
	const seen = new Set<string>();
	const push = (raw: string | undefined): void => {
		if (!raw) return;
		const file = path.resolve(expandHome(unquote(raw)));
		if (seen.has(file)) return;
		seen.add(file);
		paths.push(file);
	};

	const kept: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const match = MEDIA_LINE.exec(line);
		if (match) {
			push(match[1]);
			continue;
		}
		kept.push(line.replace(LOCAL_IMAGE, (_all, local: string) => {
			push(local);
			return "";
		}));
	}

	const body = kept
		.join("\n")
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	const dropped = Math.max(0, paths.length - limit);
	return { text: body, paths: paths.slice(0, Math.max(0, limit)), dropped };
}

/** prompt 里的入站附件块：一行一个，带本地路径，文件标大小。 */
export function mediaBlock(refs: MediaRef[]): string {
	const lines: string[] = [];
	for (const ref of refs) {
		const label = ref.kind === "image" ? "图片" : ref.kind === "audio" ? "语音" : "文件";
		if (ref.path) {
			const size = ref.size ? ` (${formatBytes(ref.size)})` : "";
			lines.push(`[用户发来的${label}] ${ref.path}${size}`);
		} else {
			lines.push(`[用户发来的${label}]（下载失败${ref.error ? `：${ref.error}` : ""}）`);
		}
		if (ref.kind === "audio") {
			if (ref.transcript) lines.push(`语音转写：${ref.transcript}`);
			else if (ref.transcriptError) lines.push(`（语音转写失败：${ref.transcriptError}）`);
		}
	}
	return lines.join("\n");
}

/** 文件名清洗：去掉路径、控制字符、危险符号，限制长度但保留扩展名。 */
export function safeFileName(name: string | undefined, fallback?: string): string {
	const raw = (name ?? "").replace(/^.*[\\/]/, "");
	const cleaned = raw
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "_")
		.replace(/\s+/g, "_")
		.replace(/_{2,}/g, "_")
		.replace(/^[.\-_]+/, "")
		.trim();
	if (!cleaned) return fallback ?? "";
	if (cleaned.length <= 80) return cleaned;
	const ext = path.extname(cleaned).slice(0, 10);
	return `${cleaned.slice(0, 80 - ext.length)}${ext}`;
}

function extFromContentType(contentType: string | undefined): string | undefined {
	if (!contentType) return undefined;
	const key = contentType.split(";")[0]!.trim().toLowerCase();
	return CONTENT_TYPE_EXT[key];
}

/**
 * 入站附件的落盘目录：`<dir>/<message_id>/<序号>_<文件名>`。
 * 一个 message 一个子目录，重发的同一张图不会互相覆盖，也方便按天清理。
 */
export class Inbox {
	constructor(readonly dir: string) {}

	ensure(): void {
		fs.mkdirSync(this.dir, { recursive: true });
	}

	dirFor(messageId: string): string {
		return path.join(this.dir, safeFileName(messageId) || "unknown");
	}

	/** 生成落盘路径并建好目录（调用方随后 writeFile 到这里）。 */
	destFor(
		messageId: string,
		index: number,
		ref: { kind: "image" | "file" | "audio"; fileName?: string; contentType?: string },
	): string {
		const dir = this.dirFor(messageId);
		fs.mkdirSync(dir, { recursive: true });
		if (ref.kind === "audio") {
			const ext = extFromContentType(ref.contentType) ?? ".ogg";
			const fallback = `audio${ext}`;
			const name = safeFileName(ref.fileName, fallback) || fallback;
			return path.join(dir, `${index}_${name}`);
		}
		const fallbackExt = extFromContentType(ref.contentType) ?? (ref.kind === "image" ? ".png" : ".bin");
		const fallback = `${ref.kind === "image" ? "image" : "file"}${fallbackExt}`;
		const name = safeFileName(ref.fileName, fallback) || fallback;
		return path.join(dir, `${index}_${name}`);
	}

	/** 删除超过 N 天的子目录；返回删掉的目录数。 */
	prune(days: number): number {
		if (!Number.isFinite(days) || days <= 0) return 0;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(this.dir, { withFileTypes: true });
		} catch {
			return 0;
		}
		const cutoff = Date.now() - days * 86_400_000;
		let removed = 0;
		for (const entry of entries) {
			const target = path.join(this.dir, entry.name);
			try {
				const stat = fs.statSync(target);
				if (stat.mtimeMs >= cutoff) continue;
				fs.rmSync(target, { recursive: true, force: true });
				removed += 1;
			} catch {
				// 清不掉就算了，不影响启动
			}
		}
		return removed;
	}
}

/** 取文件字节数，取不到就当作 0（只用于提示大小）。 */
export function fileSize(file: string): number {
	try {
		return fs.statSync(file).size;
	} catch {
		return 0;
	}
}
