import fs from "node:fs";
import path from "node:path";
import type { NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { errText, log } from "./log.js";

/**
 * 补漏轮询：飞书的事件推送不是 100% 可靠的。
 *
 * 实测（2026-12-10）长连接全程没断、SDK 也没丢（没有 stale/duplicate 日志、
 * journald 没有抑制），但用户在私聊里连发 10 条，本机只收到 3 条 ws 帧 ——
 * 也就是说有些 `im.message.receive_v1` 压根没被推过来。这个从我们这侧改不了，
 * 所以退一步：定时用 `im.v1.message.list` 拉最近消息，把事件没送到的用户消息补回来。
 *
 * 去重交给 Bridge 的 id 记录；这里只负责「拉列表 → 比时间基线 → 交给 bridge」。
 */

export const DEFAULT_POLL_INTERVAL_MS = 15_000;
const PAGE_SIZE = 20;

/** `im.v1.message.list` 返回的 item（只列用得到的字段）。 */
export interface ListedMessage {
	message_id?: string;
	chat_id?: string;
	chat_type?: string;
	msg_type?: string;
	deleted?: boolean;
	create_time?: string;
	thread_id?: string;
	root_id?: string;
	parent_id?: string;
	mentions?: { id?: string; id_type?: string; key?: string; name?: string }[];
	body?: { content?: string };
	sender?: { id?: string; id_type?: string; sender_type?: string };
}

export type ChatKind = "p2p" | "group";

export interface ChatPollerDeps {
	/** 拉某个会话最近的消息（新的在前）。 */
	listRecent(chatId: string, pageSize: number): Promise<ListedMessage[]>;
	/** 轮询到的消息从这里进；返回 false 表示已经处理过（事件已经送了），直接跳过。 */
	deliver(msg: NormalizedMessage): boolean;
	/** 要轮询的会话：chatId → p2p/group。每次 tick 重新取，方便新会话自动加入。 */
	chats(): Map<string, ChatKind>;
	/** 机器人自己的标识（open_id/app_id），用来过滤「自己发的消息」和判断群里有没有 @ 它。 */
	botIds?: () => string[];
	/** 群消息的 @ 规则：thread = 话题里免 @（默认）；always = 所有群消息都要 @。 */
	groupMention?: GroupMention;
	intervalMs?: number;
}

/** 群消息 @ 规则（与 bridge 的 Bridge.mentionOk 保持一致）。 */
export type GroupMention = "thread" | "always";

/** create_time 是毫秒时间戳的字符串。 */
export function timeOf(item: ListedMessage): number {
	const raw = item.create_time;
	if (!raw) return 0;
	const value = Number(raw);
	return Number.isFinite(value) ? value : 0;
}

/** 群里 @ 人的文本是 `@_user_1` 这种占位符，去掉再说人话。 */
function cleanMentionTokens(text: string): string {
	return text.replace(/@_user_\d+/g, " ").replace(/\s+/g, " ").trim();
}

function textOf(item: ListedMessage): string {
	const raw = item.body?.content;
	if (!raw) return "";
	try {
		const parsed = JSON.parse(raw) as { text?: unknown };
		return typeof parsed.text === "string" ? parsed.text : "";
	} catch {
		return "";
	}
}

/** 图片/文件/语音消息里的 file_key（列表接口的 body 没被 SDK 归一化，得自己拆）。 */
function resourcesOf(item: ListedMessage): NormalizedMessage["resources"] {
	if (item.msg_type !== "image" && item.msg_type !== "file" && item.msg_type !== "audio") return [];
	const raw = item.body?.content;
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const key = item.msg_type === "image" ? parsed.image_key : parsed.file_key;
		if (typeof key !== "string" || !key) return [];
		if (item.msg_type === "image") return [{ type: "image", fileKey: key }];
		if (item.msg_type === "audio") {
			const durationMs = typeof parsed.duration === "number" ? parsed.duration : undefined;
			return [{ type: "audio", fileKey: key, durationMs }];
		}
		const fileName = typeof parsed.file_name === "string" ? parsed.file_name : undefined;
		return [{ type: "file", fileKey: key, fileName }];
	} catch {
		return [];
	}
}

function mentionsBot(item: ListedMessage, botIds: string[]): boolean {
	if (botIds.length === 0) return true;
	return (item.mentions ?? []).some((mention) => !!mention.id && botIds.includes(mention.id));
}

/** 群消息该不该理：@ 了机器人算，话题（thread）里的消息在 groupMention=thread 时也算。 */
function groupMessageAllowed(item: ListedMessage, botIds: string[], groupMention: GroupMention): boolean {
	if (mentionsBot(item, botIds)) return true;
	return groupMention === "thread" && !!(item.thread_id || item.root_id);
}

/** 飞书错误码（AxiosError 里的业务码也一并看出来）。 */
function errorCode(error: unknown): number | undefined {
	const raw = error as Record<string, any> | null | undefined;
	const code = raw?.response?.data?.code ?? raw?.code ?? raw?.data?.code;
	return typeof code === "number" ? code : undefined;
}

/** 应用没拿到读消息的权限（比如群里缺 im:message.group_msg）：这种重试也没用，别刷日志。 */
function isPermissionDenied(error: unknown): boolean {
	const code = errorCode(error);
	return code === 230027 || code === 230002 || code === 230013;
}

/**
 * 把列表接口的 item 变成 bridge 能吃的消息。
 * 只认用户发的文本/图片/文件：机器人自己发的、卡片等其它类型、已删除的都跳过。
 */
export function toNormalized(
	item: ListedMessage,
	botIds: string[] = [],
	groupMention: GroupMention = "thread",
): NormalizedMessage | undefined {
	if (!item.message_id || !item.chat_id) return undefined;
	if (item.deleted) return undefined;
	const isMedia = item.msg_type === "image" || item.msg_type === "file" || item.msg_type === "audio";
	if (item.msg_type !== "text" && !isMedia) return undefined;
	const senderType = item.sender?.sender_type;
	if (senderType && senderType !== "user") return undefined;
	const senderId = item.sender?.id;
	if (!senderId || botIds.includes(senderId)) return undefined;
	const kind: ChatKind = item.chat_type === "p2p" ? "p2p" : "group";
	// 群里：主会话要 @ 机器人；话题里的追问免 @（`FEISHU_GROUP_MENTION=always` 时一律要 @）
	if (kind === "group" && !groupMessageAllowed(item, botIds, groupMention)) return undefined;
	const resources = resourcesOf(item);
	// 图片/文件拿不到 file_key 就没法下载，也就没必要送进流程
	if (isMedia && resources.length === 0) return undefined;
	const content = isMedia ? "" : cleanMentionTokens(textOf(item));
	return {
		messageId: item.message_id,
		chatId: item.chat_id,
		chatType: kind,
		senderId,
		content,
		rawContentType: item.msg_type ?? "text",
		resources,
		mentions: [],
		mentionAll: false,
		mentionedBot: kind === "p2p" ? true : mentionsBot(item, botIds),
		rootId: item.root_id || undefined,
		threadId: item.thread_id || undefined,
		replyToMessageId: item.parent_id || undefined,
		createTime: timeOf(item),
		raw: item,
	};
}

export class ChatPoller {
	private readonly baseline = new Map<string, number>();
	/** 没权限拉的会话：记下来，以后每轮直接跳过。 */
	private readonly disabled = new Set<string>();
	private timer: NodeJS.Timeout | undefined;
	private running = false;
	private stopped = false;
	private readonly intervalMs: number;

	constructor(private readonly deps: ChatPollerDeps) {
		this.intervalMs = deps.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		this.stopped = false;
		this.schedule(0);
	}

	stop(): void {
		this.stopped = true;
		this.running = false;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	private schedule(delay: number): void {
		if (this.stopped) return;
		this.timer = setTimeout(() => void this.tick(), delay);
		this.timer.unref?.();
	}

	private async tick(): Promise<void> {
		if (this.stopped) return;
		try {
			await this.pollOnce();
		} catch (error) {
			log.warn(`[poll] 轮询失败: ${errText(error)}`);
		}
		this.schedule(this.intervalMs);
	}

	/** 跑一轮（导出来是为了能测）。 */
	async pollOnce(): Promise<void> {
		for (const [chatId] of this.deps.chats()) {
			if (this.stopped) return;
			if (this.disabled.has(chatId)) continue;
			try {
				await this.pollChat(chatId);
			} catch (error) {
				log.warn(`[poll] 拉取会话 ${chatId} 失败: ${errText(error)}`);
			}
		}
	}

	private async pollChat(chatId: string): Promise<void> {
		const botIds = this.deps.botIds?.() ?? [];
		let items: ListedMessage[];
		try {
			items = await this.deps.listRecent(chatId, PAGE_SIZE);
		} catch (error) {
			if (!isPermissionDenied(error)) throw error;
			this.disabled.add(chatId);
			log.warn(
				`[poll] 没有读取会话 ${chatId} 消息的权限（code ${errorCode(error)}），已停止轮询它；` +
					`需要补权限就去开发者后台加，不然就从 FEISHU_POLL_CHATS 里删掉`,
			);
			return;
		}
		const newest = items.reduce((max, item) => Math.max(max, timeOf(item)), 0);
		const base = this.baseline.get(chatId);
		if (base === undefined) {
			// 第一轮只记基线：不要一上线就把历史消息当新任务重跑一遍
			this.baseline.set(chatId, newest);
			log.info(`[poll] 开始补漏轮询 ${chatId}（基线 ${newest ? new Date(newest).toISOString() : "空会话"}）`);
			return;
		}
		let next = base;
		let caught = 0;
		for (const item of [...items].sort((a, b) => timeOf(a) - timeOf(b))) {
			const at = timeOf(item);
			if (!at || at <= base) continue;
			next = Math.max(next, at);
			const msg = toNormalized(item, botIds, this.deps.groupMention ?? "thread");
			if (msg && this.deps.deliver(msg)) caught += 1;
		}
		if (next > base) this.baseline.set(chatId, next);
		if (caught > 0) log.warn(`[poll] ${chatId} 补收到 ${caught} 条：事件没送到本机`);
	}
}

/**
 * 需要轮询的会话记录（json 落盘，重启后还记得）。
 * 事件送来过的会话会自动记下来；也可以用它预置（第一次上线时靠配置里给）。
 */
export class ChatRegistry {
	private readonly chats = new Map<string, ChatKind>();
	private readonly file: string;

	constructor(file: string) {
		this.file = file;
		this.load();
	}

	note(chatId: string, kind: ChatKind): void {
		if (!chatId) return;
		const known = this.chats.get(chatId);
		if (known === kind) return;
		this.chats.set(chatId, kind);
		this.save();
	}

	all(): Map<string, ChatKind> {
		return new Map(this.chats);
	}

	size(): number {
		return this.chats.size;
	}

	private load(): void {
		try {
			if (!this.file || !fs.existsSync(this.file)) return;
			const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, string>;
			for (const [chatId, kind] of Object.entries(parsed)) {
				if (typeof chatId === "string" && (kind === "p2p" || kind === "group")) this.chats.set(chatId, kind);
			}
		} catch (error) {
			log.warn(`[poll] 读取会话记录失败（忽略）: ${errText(error)}`);
		}
	}

	private save(): void {
		try {
			if (!this.file) return;
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			fs.writeFileSync(this.file, `${JSON.stringify(Object.fromEntries(this.chats), null, "\t")}\n`);
		} catch (error) {
			log.warn(`[poll] 写会话记录失败（忽略）: ${errText(error)}`);
		}
	}
}
