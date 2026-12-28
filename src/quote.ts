import { errText, log } from "./log.js";

/**
 * 引用消息的正文。
 *
 * 飞书的回复消息只给一个 `parent_id`，被引用那条的正文**不在事件里**（客户端只是本地渲染）。
 * 所以「我引用了它的消息」这件事，agent 是看不见的，得自己拿 id 去 `im.v1.message.get` 拉。
 * 这里只负责「拉 + 变成人话」；拉不到（没权限/已删除）就静默降级，不影响本条消息本身。
 */

/** `im.v1.message.get` 返回的 item（只列用得到的字段）。 */
export interface FetchedMessage {
	message_id?: string;
	msg_type?: string;
	body?: { content?: string };
	sender?: { id?: string; id_type?: string; sender_type?: string };
	deleted?: boolean;
}

/** 非文本消息在 prompt 里的占位写法：agent 至少要能知道「这里不是字」，而不是瞎编内容。 */
const PLACEHOLDERS: Record<string, string> = {
	image: "[图片]",
	audio: "[语音]",
	media: "[视频]",
	file: "[文件]",
	sticker: "[表情]",
	interactive: "[卡片消息]",
	share_chat: "[群名片]",
	share_user: "[个人名片]",
	merge_forward: "[合并转发的聊天记录]",
	system: "[系统消息]",
	location: "[位置]",
	hongbao: "[红包]",
	calendar: "[日程邀请]",
	video_chat: "[视频通话]",
};

interface Segment {
	tag?: string;
	text?: string;
	href?: string;
	user_name?: string;
}

function parseJson(raw: string | undefined): any {
	if (!raw) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

/** 飞书把 @ 人写成 `@_user_1` 这种占位符，提示里去掉。 */
function clean(text: string): string {
	return text
		.replace(/@_user_\d+/g, " ")
		.replace(/[ \t]+/g, " ")
		.trim();
}

/** post 的 content 可能是 `{zh_cn: {...}}`（事件）也可能是裸的 `{title, content}`（消息接口）。 */
function postBody(data: any): { title?: string; content?: Segment[][] } | undefined {
	if (!data || typeof data !== "object") return undefined;
	if (Array.isArray(data.content)) return data as { title?: string; content?: Segment[][] };
	const wrapped = Object.values(data).find(
		(v) => !!v && typeof v === "object" && Array.isArray((v as { content?: unknown }).content),
	);
	return wrapped as { title?: string; content?: Segment[][] } | undefined;
}

function segmentText(seg: Segment): string {
	switch (seg.tag) {
		case "text":
			return seg.text ?? "";
		case "a":
			if (!seg.href) return seg.text ?? "";
			return `${seg.text ?? seg.href}(${seg.href})`;
		case "at":
			return seg.user_name ? `@${seg.user_name}` : "@某人";
		case "img":
			return "[图片]";
		case "media":
			return "[视频]";
		case "emotion":
			return "[表情]";
		default:
			return seg.text ?? "";
	}
}

/** 把一条消息的 body 转成能塞进 prompt 的纯文本（纯函数，方便测）。 */
export function messageToText(item: FetchedMessage): string {
	const type = item.msg_type ?? "";
	const data = parseJson(item.body?.content);
	if (type === "text") {
		const cleaned = clean(typeof data?.text === "string" ? data.text : "");
		if (cleaned) return cleaned;
		return item.body?.content ? "[文本消息]" : "";
	}
	if (type === "post") {
		const body = postBody(data);
		const lines = (body?.content ?? []).map((line) => (line ?? []).map(segmentText).join("").trim());
		const title = typeof body?.title === "string" ? body.title.trim() : "";
		const text = [title, ...lines].filter(Boolean).join("\n");
		return clean(text) || "[富文本消息]";
	}
	if (type === "file") {
		const name = typeof data?.file_name === "string" ? data.file_name.trim() : "";
		return name ? `[文件 ${name}]` : "[文件]";
	}
	const placeholder = PLACEHOLDERS[type];
	if (placeholder) return placeholder;
	return type ? `[${type}]` : "[未知消息]";
}

export interface QuoteContext {
	ownerOpenIds: readonly string[];
	/** 机器人自己的标识（open_id / app_id）。 */
	botIds: readonly string[];
}

/** 引用块里写清「这是谁说的」：只标身份，不去解析昵称（那要额外的通讯录权限）。 */
export function quoteHeading(senderId: string | undefined, ctx: QuoteContext): string {
	if (!senderId) return "引用消息";
	if (ctx.botIds.includes(senderId)) return "机器人";
	if (ctx.ownerOpenIds.includes(senderId)) return "你";
	return "其他成员";
}

/** 被引用的那条如果是图片/文件/语音，把 file_key 挖出来，好让桥接下载成本地路径。 */
export interface QuotedResource {
	kind: "image" | "file" | "audio";
	fileKey: string;
	fileName?: string;
	durationMs?: number;
}

export function resourceOf(item: FetchedMessage): QuotedResource | undefined {
	const data = parseJson(item.body?.content);
	if (item.msg_type === "image") {
		const key = typeof data?.image_key === "string" ? data.image_key : undefined;
		return key ? { kind: "image", fileKey: key } : undefined;
	}
	if (item.msg_type === "file") {
		const key = typeof data?.file_key === "string" ? data.file_key : undefined;
		if (!key) return undefined;
		const name = typeof data?.file_name === "string" ? data.file_name : undefined;
		return { kind: "file", fileKey: key, fileName: name };
	}
	if (item.msg_type === "audio") {
		const key = typeof data?.file_key === "string" ? data.file_key : undefined;
		if (!key) return undefined;
		const durationMs = typeof data?.duration === "number" ? data.duration : undefined;
		return { kind: "audio", fileKey: key, durationMs };
	}
	return undefined;
}

export interface QuoteFetcherDeps {
	/** 取一条消息（im.v1.message.get）；拿不到就返回 undefined。 */
	getMessage?(messageId: string): Promise<FetchedMessage | undefined>;
	/** 把被引用消息里的图片/文件落盘，返回本地路径（失败返回 undefined，不抛）。 */
	download?(messageId: string, resource: QuotedResource): Promise<string | undefined>;
	/** 每次调用重新取：bot 身份是连上之后才有的，测试里也要能改。 */
	context(): QuoteContext;
}

const CACHE_MAX = 200;

export class QuoteFetcher {
	/** messageId → 引用块（拿不到时缓存 undefined，避免同一条反复失败）。 */
	private readonly cache = new Map<string, string | undefined>();
	/** 同一类失败只 warn 一次，别把日志刷满。 */
	private readonly warned = new Set<string>();

	constructor(private readonly deps: QuoteFetcherDeps) {}

	async block(messageId: string | undefined): Promise<string | undefined> {
		if (!messageId) return undefined;
		if (this.cache.has(messageId)) return this.cache.get(messageId);

		let block: string | undefined;
		try {
			const item = await this.deps.getMessage?.(messageId);
			if (item && !item.deleted) {
				const heading = `[引用 · ${quoteHeading(item.sender?.id, this.deps.context())}]`;
				const text = messageToText(item).trim();
				const resource = resourceOf(item);
				const saved = resource ? await this.deps.download?.(messageId, resource) : undefined;
				const body = saved ? `${text} ${saved}`.trim() : text;
				block = body ? `${heading}\n${body}` : heading;
				log.debug(`[quote] 取到被引用消息 ${messageId}：${text.length} 字${saved ? `，附件 ${saved}` : ""}`);
			}
		} catch (error) {
			const key = errorKey(error);
			if (!this.warned.has(key)) {
				this.warned.add(key);
				log.warn(
					`[quote] 拉取被引用消息失败（${errText(error)}），本条按「无引用」处理；` +
						"读群消息需要 im:message.group_msg / im:message.readonly 权限",
				);
			}
		}
		this.remember(messageId, block);
		return block;
	}

	private remember(messageId: string, block: string | undefined): void {
		if (this.cache.size >= CACHE_MAX) {
			const oldest = this.cache.keys().next().value;
			if (oldest !== undefined) this.cache.delete(oldest);
		}
		this.cache.set(messageId, block);
	}
}

function errorKey(error: unknown): string {
	const raw = error as Record<string, any> | null | undefined;
	const code = raw?.response?.data?.code ?? raw?.code ?? raw?.data?.code;
	return typeof code === "number" ? `code:${code}` : errText(error).slice(0, 80);
}
