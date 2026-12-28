import fs from "node:fs";
import path from "node:path";
import {
	createLarkChannel,
	Domain,
	LoggerLevel,
	type CardActionEvent,
	type NormalizedMessage,
} from "@larksuiteoapi/node-sdk";
import type { Config } from "./config.js";
import { codeBlock, confirmCard, decidedCard } from "./cards.js";
import { errText, log } from "./log.js";
import {
	expandHome,
	fileSize,
	formatBytes,
	Inbox,
	MAX_ATTACHMENTS,
	mediaBlock,
	type MediaRef,
	parseOutbound,
	planAttachment,
	stripMediaPlaceholders,
} from "./media.js";
import { ChatPoller, ChatRegistry, type ChatKind, type ListedMessage } from "./poll.js";
import { truncate, type PiLike, type ToolActivity, type UiRequest } from "./pi.js";
import { QuoteFetcher, type FetchedMessage, type QuotedResource } from "./quote.js";
import { RuntimeStore } from "./runtime.js";
import { findSession, listSessions, type SessionInfo } from "./sessions.js";
import { createTranscriber, type Transcriber } from "./asr.js";
import { nextRunAt, parseCron } from "./cron.js";
import { ScheduleRunner, ScheduleStore, type ScheduleEntry } from "./schedule.js";

/** Bridge 用到的 channel 能力（抽出来是为了能拿假 channel 跑测试）。 */
export interface LarkLike {
	on(event: string, handler: (payload: any) => void): unknown;
	send(chatId: string, content: any, opts?: any): Promise<{ messageId: string }>;
	editMessage(messageId: string, text: string): Promise<unknown>;
	updateCard(messageId: string, card: unknown): Promise<unknown>;
	connect(): Promise<void>;
	disconnect(): Promise<void>;
	botIdentity?: { name?: string; openId?: string };
	/** SDK 的 HTTP client，补漏轮询用（假 channel 里没有）。 */
	rawClient?: any;
}

type PendingKind = "confirm" | "select" | "text";

interface PendingUi {
	id: string;
	kind: PendingKind;
	chatId: string;
	messageId?: string;
	title: string;
	body: string;
	options?: string[];
	createdAt: number;
	timer?: NodeJS.Timeout;
}

const UI_SAFETY_MS = 15_000;
const PROGRESS_INTERVAL_MS = 2_000;
/** 进度编辑的退避倍数：间隔 = 初始间隔 × 2^编辑次数，封顶为初始间隔的这么多倍（2s → 15s）。 */
const PROGRESS_BACKOFF_CAP = 7.5;
const HELP_TEXT = [
	"**飞书 ↔ 本地 Pi Agent**",
	"",
	"- 直接发消息 = 给 Agent 下任务（读文件、跑命令、改代码）",
	"- `/status` 查看状态，`/stop` 中止当前任务",
	"- `/reset` 清空对话上下文（开新会话）",
	"- `/sessions` 查看最近会话，`/resume <序号|id>` 恢复会话",
	"- `/model [provider/model]` 切换模型，`/thinking [级别]` 切换思考强度",
	"- `/cwd [目录]` 查看或切换工作目录（会开新会话）",
	"- `/schedule add <cron> <任务>` 添加定时任务，`/schedule list` 查看",
	"- 危险命令会弹确认卡片，点按钮或回 `允许` / `拒绝`",
	"- 只有白名单里的人能指挥它",
].join("\n");

type EditOutcome = "edited" | "exhausted" | "failed";

/** 飞书对同一条消息的编辑次数有上限（im.v1.message.update 最多 20 次），撞上后返回这种错误。 */
function isEditExhausted(error: unknown): boolean {
	const raw = error as Record<string, any> | null | undefined;
	if (!raw) return false;
	const candidates: unknown[] = [
		raw.msg,
		raw.message,
		raw?.response?.data?.msg,
		raw?.response?.data?.message,
		raw?.data?.msg,
		raw?.data?.message,
	];
	const haystack = candidates
		.filter((c): c is string | number => typeof c === "string" || typeof c === "number")
		.map((c) => String(c).toLowerCase())
		.join("\n");
	return haystack.includes("reached the number of times") || haystack.includes("can be edited");
}

/** 生产用 channel：长连接 + 白名单策略 + 关掉 SDK 自带排队/防抖。 */
export function createFeishuChannel(cfg: Config): LarkLike {
	const channel = createLarkChannel({
		appId: cfg.feishu.appId,
		appSecret: cfg.feishu.appSecret,
		domain: resolveDomain(cfg.feishu.domain),
		// FEISHU_SDK_LOG=debug 能看到 ws 收帧 / safety 丢消息的原始原因
		loggerLevel: process.env.FEISHU_SDK_LOG?.toLowerCase() === "debug" ? LoggerLevel.debug : LoggerLevel.info,
		transport: "websocket",
		policy: {
			// 白名单为空时用 open，否则消息根本到不了我们手里（也就发现不了 open_id）
			dmMode: cfg.probeMode ? "open" : "allowlist",
			dmAllowlist: cfg.probeMode ? undefined : [...cfg.feishu.ownerOpenIds],
			groupAllowlist: cfg.feishu.groupAllowlist.length > 0 ? [...cfg.feishu.groupAllowlist] : undefined,
			// @ 判定放到 bridge 里自己做：话题（thread）里的回复不带 @，SDK 在这里会直接丢掉。
			// 规则见 Bridge.mentionOk()：群里要 @，话题内免 @。
			requireMention: false,
			respondToMentionAll: false,
		},
		safety: {
			// 我们自己串行化任务；SDK 的聊天队列会把卡片点击也一起堵住
			chatQueue: { enabled: false },
			batch: { text: { delayMs: 0 } },
		},
		outbound: { textChunkLimit: 3500 },
	});
	return channel as unknown as LarkLike;
}

export class Bridge {
	private readonly channel: LarkLike;
	private readonly progressIntervalMs: number;
	private readonly pendingUi = new Map<string, PendingUi>();
	private jobChain: Promise<void> = Promise.resolve();
	private queueDepth = 0;
	private activeChatId?: string;
	/** 本轮对话的回复锚点，卡片/提示都按它落位。 */
	private activeAnchor?: ReplyAnchor;
	/** 事件路径已经处理过的消息（补漏轮询要跳过它们）。 */
	private readonly eventIds = new IdRing();
	/** 轮询补回来的消息（事件要是迟到，就跳过重复的）。 */
	private readonly polledIds = new IdRing();
	private readonly chats: ChatRegistry;
	private readonly poller?: ChatPoller;
	private readonly quotes: QuoteFetcher;
	/** 收发图片/文件的开关与落盘目录（FEISHU_MEDIA=off 时整块关掉）。 */
	private readonly mediaEnabled: boolean;
	private readonly inbox: Inbox;
	private readonly runtime: RuntimeStore;
	private readonly transcriber?: Transcriber;
	private readonly schedules: ScheduleStore;
	private readonly scheduleRunner: ScheduleRunner;
	/** 最近一次 /sessions 的列表，供 /resume <序号> 使用。 */
	private lastSessions: SessionInfo[] = [];

	constructor(
		private readonly cfg: Config,
		private readonly pi: PiLike,
		channel?: LarkLike,
		opts: { progressIntervalMs?: number; runtime?: RuntimeStore } = {},
	) {
		this.channel = channel ?? createFeishuChannel(cfg);
		this.progressIntervalMs = opts.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
		this.mediaEnabled = cfg.feishu.media;
		this.inbox = new Inbox(cfg.feishu.inboxDir);
		this.runtime = opts.runtime ?? new RuntimeStore(cfg.pi.stateFile ?? "");
		this.transcriber = cfg.asr ? createTranscriber(cfg.asr) : undefined;
		this.schedules = new ScheduleStore(cfg.schedule?.file ?? "");
		this.scheduleRunner = new ScheduleRunner({
			store: this.schedules,
			enqueue: (entry) => this.enqueueSchedule(entry),
			tickMs: cfg.schedule?.tickMs,
			graceMs: cfg.schedule?.graceMs,
		});
		this.quotes = new QuoteFetcher({
			getMessage: (messageId) => this.fetchMessage(messageId),
			download: (messageId, resource) => this.saveResource(messageId, resource),
			context: () => ({ ownerOpenIds: this.cfg.feishu.ownerOpenIds, botIds: this.botIds() }),
		});
		this.chats = new ChatRegistry(cfg.poll?.stateFile ?? "");
		for (const entry of cfg.poll?.seed ?? []) {
			const [chatId, kind] = entry.split(":");
			if (chatId) this.chats.note(chatId, kind === "p2p" ? "p2p" : "group");
		}
		const pollIntervalMs = cfg.poll?.intervalMs ?? 0;
		if (pollIntervalMs > 0 && !cfg.probeMode) {
			this.poller = new ChatPoller({
				intervalMs: pollIntervalMs,
				listRecent: (chatId, pageSize) => this.listRecent(chatId, pageSize),
				deliver: (msg) => this.ingestPolled(msg),
				chats: () => this.chats.all(),
				botIds: () => this.botIds(),
				groupMention: cfg.feishu.groupMention,
			});
			log.info(
				`[poll] 补漏轮询已启用：每 ${Math.round(pollIntervalMs / 1000)}s 拉一次，已知会话 ${this.chats.size()} 个`,
			);
		}
	}

	async start(): Promise<void> {
		this.registerHandlers();
		await this.channel.connect();
		const bot = this.channel.botIdentity;
		log.info(`[feishu] 长连接已建立${bot ? `，机器人：${bot.name}（${bot.openId}）` : ""}`);
		log.info(`[feishu] 白名单 open_id：${this.cfg.feishu.ownerOpenIds.join(", ")}`);
		if (this.cfg.probeMode) {
			log.warn("[feishu] 首次配置模式：给机器人发条消息，它会回复你的 open_id；不会执行任何任务");
		}
		log.info(`[agent] cwd=${this.cfg.pi.cwd} 会话目录=${this.cfg.pi.sessionDir}`);
		if (this.mediaEnabled) {
			const removed = this.inbox.prune(this.cfg.feishu.inboxKeepDays);
			log.info(
				`[media] 收发附件已开启：目录=${this.inbox.dir}` +
					(removed > 0 ? `（清理了 ${removed} 个过期目录）` : ""),
			);
		} else {
			log.info("[media] FEISHU_MEDIA=off：不下载、不解析附件，入站图片/文件按普通文本处理");
		}
		this.poller?.start();
		if (this.cfg.schedule?.file) {
			this.scheduleRunner.start();
			log.info(`[schedule] 定时任务已启用：${this.schedules.list().length} 条，文件=${this.cfg.schedule.file}`);
		}
	}

	async stop(): Promise<void> {
		this.scheduleRunner.stop();
		this.poller?.stop();
		for (const [, pending] of this.pendingUi) clearTimeout(pending.timer);
		this.pendingUi.clear();
		try {
			await this.channel.disconnect();
		} catch (error) {
			log.warn(`[feishu] 断开失败: ${errText(error)}`);
		}
	}

	private registerHandlers(): void {
		// 入站一律落日志：飞书不吭声时，靠它区分「事件没到」和「到了但没处理」。
		this.channel.on("message", (msg) => {
			void this.onMessage(msg).catch((error) => log.error(`[feishu] 处理消息异常: ${errText(error)}`));
		});
		this.channel.on("cardAction", (evt) => {
			void this.onCardAction(evt).catch((error) => log.error(`[feishu] 处理卡片点击异常: ${errText(error)}`));
		});
		// SDK 自己的策略拦截（没 @ 机器人、白名单外、私聊关闭）也得能看见
		this.channel.on("reject", (evt) => log.warn(`[feishu] 消息 ${evt.messageId} 被策略拦下：${evt.reason}`));
		this.channel.on("botAdded", (evt) => {
			void this.channel
				.send(evt.chatId, { markdown: "👋 我是本地 Pi Agent 的飞书入口。发消息给我就能下任务，发 `/help` 看用法。" })
				.catch((error) => log.warn(`[feishu] 欢迎语发送失败: ${errText(error)}`));
		});
		this.channel.on("error", (error) => log.error(`[feishu] ${error.code}: ${error.message}`));

		this.pi.on("ui_request", (req: UiRequest) => void this.onUiRequest(req));
		this.pi.on("down", (info: { wasActive: boolean }) => {
			const chatId = this.activeChatId;
			if (!chatId || !info.wasActive) return;
			const resumed = this.cfg.pi.resume !== false;
			void this.sendText(
				chatId,
				resumed
					? "⚠️ Agent 进程异常退出，已自动重启并恢复会话，请重发刚才的任务。"
					: "⚠️ Agent 进程异常退出，已自动重启。会话上下文已重置，请重发刚才的任务。",
			);
		});
	}

	private isOwner(openId: string | undefined): boolean {
		return !!openId && this.cfg.feishu.ownerOpenIds.includes(openId);
	}

	/**
	 * 群消息的 @ 规则（SDK 的 requireMention 已关掉，判定挪到这里）：
	 * - 私聊：一律处理；
	 * - 群主会话：必须 @ 机器人；
	 * - 话题（thread）里的消息：免 @——飞书的 @ 只加在显式 @ 的那条上，话题里的追问天然没有 @，
	 *   不放宽就变成「每回一句都得重新 @」。
	 * `FEISHU_GROUP_MENTION=always` 可以把规则退回「所有群消息都要 @」。
	 */
	private mentionOk(msg: NormalizedMessage): boolean {
		if (msg.chatType !== "group") return true;
		// @所有人 不算在跟机器人说话（SDK 策略也会拦，这里保持一致，方便测试）
		if (msg.mentionAll && !msg.mentionedBot) return false;
		if (this.cfg.feishu.groupMention === "always") return !!msg.mentionedBot;
		return !!msg.mentionedBot || !!(msg.threadId || msg.rootId);
	}

	/** 机器人自己的各种 id（open_id 和 app_id 都算），轮询时用来过滤自己发的消息。 */
	private botIds(): string[] {
		const ids = new Set<string>();
		const openId = this.channel.botIdentity?.openId;
		if (openId) ids.add(openId);
		if (this.cfg.feishu.appId) ids.add(this.cfg.feishu.appId);
		return [...ids];
	}

	/** 补漏轮询拉到的消息从这里进；返回 false 表示已经处理过（事件送了或轮询处理过了）。 */
	private ingestPolled(msg: NormalizedMessage): boolean {
		if (this.eventIds.has(msg.messageId) || this.polledIds.has(msg.messageId)) return false;
		this.polledIds.add(msg.messageId);
		log.warn(`[poll] 补收消息 chat=${msg.chatId} msg=${msg.messageId}：${truncate(msg.content.trim(), 60) || "（空）"}`);
		void this.handleIncoming(msg).catch((error) => log.error(`[poll] 处理补收消息异常: ${errText(error)}`));
		return true;
	}

	/** 拉会话最近的消息（补漏轮询用）。 */
	private async listRecent(chatId: string, pageSize: number): Promise<ListedMessage[]> {
		const api = this.channel.rawClient?.im?.v1?.message?.list;
		if (typeof api !== "function") throw new Error("channel 没有暴露 rawClient，无法补漏轮询");
		const res = await api({
			params: {
				container_id_type: "chat",
				container_id: chatId,
				sort_type: "ByCreateTimeDesc",
				page_size: pageSize,
			},
		});
		return (res?.data?.items ?? []) as ListedMessage[];
	}

	/** 取一条消息（拉被引用内容用）；假 channel 没有 rawClient 就当作拿不到。 */
	private async fetchMessage(messageId: string): Promise<FetchedMessage | undefined> {
		const api = this.channel.rawClient?.im?.v1?.message?.get;
		if (typeof api !== "function") return undefined;
		const res = await api({ path: { message_id: messageId } });
		const items = (res?.data?.items ?? []) as FetchedMessage[];
		return items[0];
	}

	/** 把被引用的那条正文拼到 prompt 前面（拿不到就原样返回）。 */
	private async withQuote(msg: NormalizedMessage, text: string): Promise<string> {
		const parentId = msg.replyToMessageId;
		if (!parentId || parentId === msg.messageId) return text;
		const block = await this.quotes.block(parentId);
		return block ? `${block}\n\n---\n${text}` : text;
	}

	/** 把一条消息里的图片/文件/语音全下载到 inbox（失败也返回 ref，只是没有 path）。 */
	private async saveIncoming(msg: NormalizedMessage): Promise<MediaRef[]> {
		const refs: MediaRef[] = [];
		let index = 0;
		for (const resource of msg.resources ?? []) {
			if (resource.type !== "image" && resource.type !== "file" && resource.type !== "audio") continue;
			index += 1;
			const kind = resource.type;
			const saved = await this.saveResource(
				msg.messageId,
				{ kind, fileKey: resource.fileKey, fileName: resource.fileName },
				index,
			);
			if (!saved) {
				refs.push({ kind, name: resource.fileName, error: "下载失败" });
				continue;
			}
			const ref: MediaRef = { kind, path: saved, size: fileSize(saved), name: resource.fileName };
			if (kind === "audio") {
				if (!this.transcriber) {
					ref.transcriptError = "未启用语音功能";
				} else {
					try {
						ref.transcript = await this.transcriber.transcribe(saved);
						log.info(`[asr] ${msg.messageId} 语音转写完成：${truncate(ref.transcript, 80)}`);
					} catch (error) {
						ref.transcriptError = errText(error);
						log.warn(`[asr] ${msg.messageId} 语音转写失败: ${errText(error)}`);
					}
				}
			}
			refs.push(ref);
		}
		return refs;
	}

	/** 下载一条消息里的资源到 inbox；拿不到就返回 undefined（不抛，静默降级）。 */
	private async saveResource(messageId: string, resource: QuotedResource, index = 1): Promise<string | undefined> {
		const api = this.channel.rawClient?.im?.v1?.messageResource?.get;
		if (typeof api !== "function") return undefined;
		let res: any;
		try {
			res = await api({
				// 飞书资源下载接口只认 image / file，语音也走 file
				params: { type: resource.kind === "audio" ? "file" : resource.kind },
				path: { message_id: messageId, file_key: resource.fileKey },
			});
		} catch (error) {
			log.warn(`[media] 下载附件失败 ${messageId}/${resource.fileKey}: ${errText(error)}`);
			return undefined;
		}
		// 飞书给的图片可能不是 png（jpeg 最常见），扩展名错了模型就读不了，所以看响应头。
		const headers = res?.headers ?? {};
		const contentType =
			typeof headers["content-type"] === "string" ? headers["content-type"] : headers["Content-Type"];
		let dest: string;
		try {
			dest = this.inbox.destFor(messageId, index, {
				kind: resource.kind,
				fileName: resource.fileName,
				contentType: typeof contentType === "string" ? contentType : undefined,
			});
		} catch (error) {
			log.warn(`[media] 准备附件目录失败 ${messageId}: ${errText(error)}`);
			return undefined;
		}
		try {
			await res.writeFile(dest);
			log.debug(`[media] 已下载附件 ${messageId}/${resource.fileKey} → ${dest}`);
			return dest;
		} catch (error) {
			log.warn(`[media] 写附件失败 ${dest}: ${errText(error)}`);
			return undefined;
		}
	}

	// ── 入站消息 ────────────────────────────────────────────

	private async onMessage(msg: NormalizedMessage): Promise<void> {
		if (this.polledIds.has(msg.messageId)) {
			log.debug(`[feishu] ${msg.messageId} 已经由补漏轮询处理过，跳过这条迟到的事件`);
			return;
		}
		this.eventIds.add(msg.messageId);
		await this.handleIncoming(msg);
	}

	/** 事件和补漏轮询共同的入口（去重已经在外面做完了）。 */
	private async handleIncoming(msg: NormalizedMessage): Promise<void> {
		this.chats.note(msg.chatId, msg.chatType === "p2p" ? "p2p" : "group");
		log.info(
			`[feishu] 收到消息 chat=${msg.chatId} msg=${msg.messageId} from=${msg.senderId}` +
				`${msg.threadId ? ` thread=${msg.threadId}` : ""}${msg.rootId ? ` root=${msg.rootId}` : ""}` +
				`：${truncate(msg.content.trim(), 60) || "（空）"}`,
		);
		if (!this.mentionOk(msg)) {
			log.debug(
				`[feishu] 群消息没 @ 机器人也不在话题里，忽略 chat=${msg.chatId} msg=${msg.messageId}`,
			);
			return;
		}
		if (this.cfg.probeMode) {
			await this.handleProbe(msg);
			return;
		}
		if (!this.isOwner(msg.senderId)) {
			log.warn(`[feishu] 非白名单用户 ${msg.senderId} 发来消息，已忽略`);
			return;
		}
		const text = stripMediaPlaceholders(msg.content);
		// 待处理的确认/选择题优先：用户回「允许」时顺手带张图，不能把图混进确认分支。
		if (text && this.tryResolvePendingText(msg, text)) {
			if (msg.resources?.length > 0) {
				log.warn(`[media] ${msg.messageId} 按确认/选择处理，忽略了 ${msg.resources.length} 个附件`);
			}
			return;
		}
		if (text.startsWith("/")) {
			if (msg.resources?.length > 0) {
				log.warn(`[media] ${msg.messageId} 是命令（${text.split(/\s+/)[0]}），忽略了 ${msg.resources.length} 个附件`);
			}
			await this.handleCommand(msg, text);
			return;
		}
		// 语音是可选能力：没有配置转写处理程序时直接拒绝，不下载也不入队。
		const hasAudio = msg.resources?.some((resource) => resource.type === "audio") ?? false;
		if (hasAudio && !this.transcriber) {
			await this.replyText(msg, "当前未启用语音功能，暂不支持语音消息。");
			return;
		}
		// 入站附件先落盘：事件里只有 file_key，模型看不到内容，得给它本地路径。
		const refs = this.mediaEnabled && msg.resources?.length > 0 ? await this.saveIncoming(msg) : [];
		const audios = refs.filter((ref) => ref.kind === "audio");
		if (audios.length > 0) {
			const failed = audios.filter((ref) => !ref.transcript);
			for (const ref of failed) {
				await this.replyText(
					msg,
					`⚠️ 语音转写失败：${ref.transcriptError ?? "未知原因"}${ref.path ? `（音频已保存：${ref.path}）` : ""}`,
				);
			}
			if (failed.length === audios.length && !text) return;
		}
		const block = mediaBlock(refs);
		const prompt = block ? (text ? `${text}\n\n${block}` : block) : text;
		if (!prompt) {
			await this.replyText(msg, "（这条消息没有可处理的内容：支持文本、图片、文件、语音）");
			return;
		}
		if (refs.length > 0) {
			log.info(`[media] ${msg.messageId} 附件：${refs.map((r) => r.path ?? r.error).join(", ")}`);
		}
		this.enqueue(msg, prompt);
	}

	/** 首次配置模式：不管谁发消息，只回 open_id，不执行任何任务。 */
	private async handleProbe(msg: NormalizedMessage): Promise<void> {
		const openId = msg.senderId ?? "未知";
		log.warn(`[feishu] 探测到 open_id=${openId}（chat=${msg.chatId}），已拒绝执行`);
		await this.replyText(
			msg,
			[
				`你的 open_id：${openId}`,
				"",
				"把它填进 ~/Development/feishu-agent/.env 的 OWNER_OPEN_IDS，然后重启服务：",
				"systemctl --user restart feishu-agent   # 或重跑 npm start",
				"",
				"（现在是首次配置模式，不会执行任何任务）",
			].join("\n"),
		);
	}

	private enqueue(msg: NormalizedMessage, text: string, ackText?: string): void {
		const ahead = this.queueDepth;
		this.queueDepth += 1;
		const ack = this.replyAndGetId(
			msg,
			ahead > 0 ? `⏳ 已排队（前面还有 ${ahead} 个任务）` : (ackText ?? "⏳ 收到，开始处理…"),
		);
		this.jobChain = this.jobChain
			.then(() => this.execute(msg, text, ack))
			.catch((error) => {
				log.error(`[agent] 任务异常: ${errText(error)}`);
				void this.replyText(msg, `❌ 任务执行失败：${errText(error)}`);
			})
			.finally(() => {
				this.queueDepth = Math.max(0, this.queueDepth - 1);
				if (this.queueDepth === 0) {
					this.activeChatId = undefined;
					this.activeAnchor = undefined;
				}
			});
	}

	private async execute(
		msg: NormalizedMessage,
		text: string,
		ackPromise: Promise<string | undefined>,
	): Promise<void> {
		const messageId = await ackPromise;
		const progress = new Progress(this, messageId, msg.chatId, anchorOf(msg), this.progressIntervalMs);
		this.activeChatId = msg.chatId;
		this.activeAnchor = anchorOf(msg);

		let result;
		try {
			const prompt = await this.withQuote(msg, text);
			result = await this.pi.run(prompt, {
				onDelta: (delta) => progress.onDelta(delta),
				onToolStart: (activity) => progress.onToolStart(activity),
				onToolEnd: (toolName, isError) => progress.onToolEnd(toolName, isError),
				onNotice: (notice) => progress.onNotice(notice),
			});
		} catch (error) {
			progress.stop();
			await progress.finish(`❌ 没能跑起来：${errText(error)}`);
			return;
		}

		const seconds = Math.round(result.durationMs / 1000);
		if (result.aborted) {
			progress.stop();
			await progress.finish(`🛑 已中止 · ${seconds}s`);
			return;
		}
		if (result.handled) {
			progress.stop();
			await progress.finish("✅ 已处理");
			return;
		}

		progress.stop();
		await progress.finish(`✅ 完成 · ${seconds}s · ${result.toolCalls} 步`);

		const raw = result.text.trim();
		// agent 用 `MEDIA:/路径` 说「把这个发给我」；FEISHU_MEDIA=off 时当普通文本处理。
		const plan = this.mediaEnabled
			? parseOutbound(raw)
			: { text: raw, paths: [] as string[], dropped: 0 };
		const answer = plan.text.trim();
		if (answer) {
			await this.sendMarkdown(msg, answer);
		} else if (plan.paths.length === 0) {
			if (result.errors.length > 0) {
				await this.sendMarkdown(msg, `⚠️ 没有文字输出，但有报错：\n\n${codeBlock(result.errors.join("\n"))}`);
			} else {
				await this.sendMarkdown(msg, "✅ 完成（这一轮没有文字输出）");
			}
		}
		if (plan.dropped > 0) {
			log.warn(`[media] 附件超过 ${MAX_ATTACHMENTS} 个，忽略了 ${plan.dropped} 个`);
		}
		if (plan.paths.length > 0) await this.sendAttachments(msg, plan.paths);
	}

	/** 把结果里的本地文件发出去：图片内联，其它作为可下载的文件消息。 */
	private async sendAttachments(msg: NormalizedMessage, paths: string[]): Promise<void> {
		const anchor = anchorOf(msg);
		const failures: string[] = [];
		for (const raw of paths.slice(0, MAX_ATTACHMENTS)) {
			const file = path.resolve(raw);
			try {
				const stat = fs.statSync(file);
				if (!stat.isFile()) throw new Error("不是普通文件");
				const plan = planAttachment(file, stat.size);
				if ("error" in plan) throw new Error(plan.error);
				if (plan.kind === "image") {
					await this.channel.send(msg.chatId, { image: { source: file } }, anchor);
				} else {
					await this.channel.send(msg.chatId, { file: { source: file, fileName: path.basename(file) } }, anchor);
				}
				log.info(`[media] 已发送${plan.kind === "image" ? "图片" : "文件"} ${file}（${formatBytes(stat.size)}）`);
			} catch (error) {
				failures.push(`${raw}（${errText(error)}）`);
				log.warn(`[media] 发送附件失败 ${raw}: ${errText(error)}`);
			}
		}
		if (failures.length > 0) {
			await this.sendText(
				msg.chatId,
				["⚠️ 附件没发出去：", ...failures.map((line) => `- ${line}`)].join("\n"),
				anchor,
			);
		}
	}

	private async handleCommand(msg: NormalizedMessage, text: string): Promise<void> {
		const [rawCmd = "", ...rest] = text.split(/\s+/);
		const cmd = rawCmd.toLowerCase();
		switch (cmd) {
			case "/help":
			case "/start": {
				await this.sendMarkdown(msg, HELP_TEXT);
				return;
			}
			case "/reset":
			case "/new": {
				await this.pi.abort();
				try {
					await this.pi.newSession();
					await this.replyText(msg, "🆕 新会话已开始，之前的上下文不再带过来。");
				} catch (error) {
					await this.replyText(msg, `❌ 重置失败：${errText(error)}`);
				}
				return;
			}
			case "/stop":
			case "/abort": {
				if (!this.pi.isBusy) {
					await this.replyText(msg, "现在没有在跑的任务。");
					return;
				}
				await this.replyText(msg, "🛑 正在中止…");
				await this.pi.abort();
				return;
			}
			case "/status": {
				await this.sendStatus(msg);
				return;
			}
			case "/sessions": {
				await this.sendSessions(msg);
				return;
			}
			case "/resume": {
				await this.resumeSession(msg, rest.join(" ").trim());
				return;
			}
			case "/model": {
				await this.handleModelCommand(msg, rest.join(" ").trim());
				return;
			}
			case "/thinking": {
				await this.handleThinkingCommand(msg, rest.join(" ").trim());
				return;
			}
			case "/cwd": {
				await this.handleCwdCommand(msg, rest.join(" ").trim());
				return;
			}
			case "/schedule": {
				await this.handleScheduleCommand(msg, text.slice(rawCmd.length).trim());
				return;
			}
			default:
				await this.replyText(msg, `未知命令 ${cmd}，发 /help 看用法。`);
		}
	}

	private currentCwd(): string {
		return this.runtime.load().cwd ?? this.cfg.pi.cwd;
	}

	private async sendSessions(msg: NormalizedMessage): Promise<void> {
		const sessions = listSessions(this.cfg.pi.sessionDir, { cwd: this.currentCwd(), limit: 10 });
		this.lastSessions = sessions;
		if (sessions.length === 0) {
			await this.replyText(msg, "当前工作目录下还没有历史会话。");
			return;
		}
		const current = this.runtime.load().sessionFile;
		const lines = ["**最近会话**（发 `/resume <序号>` 恢复）", ""];
		sessions.forEach((session, index) => {
			const label = session.name || session.snippet || "（无标题）";
			const mark = current && path.resolve(current) === path.resolve(session.path) ? " ← 当前" : "";
			lines.push(`${index + 1}. ${label} · ${formatTime(session.mtimeMs)} · \`${session.id.slice(0, 8)}\`${mark}`);
		});
		await this.sendMarkdown(msg, lines.join("\n"));
	}

	private async resumeSession(msg: NormalizedMessage, ref: string): Promise<void> {
		if (!ref) {
			await this.replyText(msg, "用法：/resume <序号|会话id|路径>（先发 /sessions 看列表）");
			return;
		}
		if (this.pi.isBusy) {
			await this.replyText(msg, "有任务在跑，先 /stop 或等它结束再恢复会话。");
			return;
		}
		const sessions = this.lastSessions.length > 0
			? this.lastSessions
			: listSessions(this.cfg.pi.sessionDir, { cwd: this.currentCwd(), limit: 20 });
		const found = findSession(sessions, ref) ?? findSession(
			listSessions(this.cfg.pi.sessionDir, { cwd: this.currentCwd(), limit: 20 }),
			ref,
		);
		if (!found) {
			await this.replyText(msg, `❌ 没找到会话 ${ref}，发 /sessions 看可用列表。`);
			return;
		}
		try {
			await this.pi.switchSession(found.path);
			this.runtime.update({ sessionFile: found.path });
			const label = found.name || found.snippet || found.id.slice(0, 8);
			await this.replyText(msg, `✅ 已恢复会话：${label}（${found.id.slice(0, 8)}）`);
		} catch (error) {
			await this.replyText(msg, `❌ 恢复会话失败：${errText(error)}`);
		}
	}

	private async handleModelCommand(msg: NormalizedMessage, wanted: string): Promise<void> {
		let state: any = undefined;
		try {
			state = await this.pi.getState();
		} catch (error) {
			log.warn(`[agent] get_state 失败: ${errText(error)}`);
		}
		let models: any[] = [];
		try {
			models = await this.pi.getAvailableModels();
		} catch (error) {
			log.warn(`[agent] get_available_models 失败: ${errText(error)}`);
		}
		const idOf = (m: any): string => String(m?.id ?? m?.modelId ?? m?.model ?? m?.name ?? "");
		const provOf = (m: any): string => String(m?.provider ?? "");
		const fullOf = (m: any): string => (provOf(m) ? `${provOf(m)}/${idOf(m)}` : idOf(m));
		const current = state?.model
			? `${state.model.provider}/${state.model.id}`
			: (this.runtime.load().model ?? "未知");
		if (!wanted || wanted.toLowerCase() === "list") {
			const lines = [`当前模型：${current}`, ""];
			if (models.length > 0) {
				lines.push("可用模型：");
				for (const m of models.slice(0, 30)) {
					const full = fullOf(m);
					const mark = full === current ? " ✅" : "";
					const vision = Array.isArray(m?.input) && m.input.includes("image") ? " [图]" : "";
					lines.push(`- ${full}${vision}${mark}`);
				}
				if (models.length > 30) lines.push(`- …共 ${models.length} 个`);
			} else {
				lines.push("（没拿到可用模型列表，可直接用 /model provider/model 尝试切换）");
			}
			lines.push("", "用法：/model <provider/model> · /model reset");
			await this.sendMarkdown(msg, lines.join("\n"));
			return;
		}
		const spec = wanted.replace(/^[`'\"]+|[`'\"]+$/g, "").trim();
		if (spec.toLowerCase() === "reset") {
			const fallback = this.cfg.pi.model?.trim();
			if (!fallback) {
				this.runtime.update({ model: undefined });
				await this.replyText(msg, "已清除运行期模型覆盖，重启 feishu-agent 后使用 pi 默认模型。");
				return;
			}
			const slash = fallback.indexOf("/");
			if (slash <= 0 || slash === fallback.length - 1) {
				await this.replyText(msg, `❌ AGENT_MODEL 不是 provider/model 格式：${fallback}`);
				return;
			}
			const provider = fallback.slice(0, slash);
			const modelId = fallback.slice(slash + 1);
			try {
				await this.pi.setModel(provider, modelId);
				this.runtime.update({ model: `${provider}/${modelId}` });
				await this.replyText(msg, `✅ 已恢复默认模型 ${provider}/${modelId}`);
			} catch (error) {
				await this.replyText(msg, `❌ 恢复默认模型失败：${errText(error)}`);
			}
			return;
		}
		let provider: string | undefined;
		let modelId: string | undefined;
		const exact = models.find((m) => fullOf(m) === spec || idOf(m) === spec);
		const fuzzy = models.filter((m) => fullOf(m).endsWith(`/${spec}`) || idOf(m).endsWith(spec));
		const hits = exact ? [exact] : fuzzy;
		if (hits.length === 1) {
			provider = provOf(hits[0]);
			modelId = idOf(hits[0]);
		} else if (hits.length > 1) {
			await this.replyText(msg, `❌ ${spec} 匹配到多个模型，请写全：${hits.slice(0, 10).map(fullOf).join("、")}`);
			return;
		} else if (spec.includes("/")) {
			if (models.length > 0) {
				await this.replyText(msg, `❌ 没有模型 ${spec}，发 /model 查看可用列表。`);
				return;
			}
			const index = spec.indexOf("/");
			provider = spec.slice(0, index);
			modelId = spec.slice(index + 1);
		} else {
			await this.replyText(msg, `❌ 没有模型 ${spec}，发 /model 查看可用列表。`);
			return;
		}
		if (!provider || !modelId) {
			await this.replyText(msg, "用法：/model <provider/model>");
			return;
		}
		try {
			await this.pi.setModel(provider, modelId);
			this.runtime.update({ model: `${provider}/${modelId}` });
			await this.replyText(msg, `✅ 模型已切换为 ${provider}/${modelId}`);
		} catch (error) {
			await this.replyText(msg, `❌ 切换模型失败：${errText(error)}`);
		}
	}

	private async handleThinkingCommand(msg: NormalizedMessage, wanted: string): Promise<void> {
		let state: any = undefined;
		try {
			state = await this.pi.getState();
		} catch (error) {
			log.warn(`[agent] get_state 失败: ${errText(error)}`);
		}
		let levels: string[] = [];
		try {
			levels = await this.pi.getAvailableThinkingLevels();
		} catch (error) {
			log.warn(`[agent] get_available_thinking_levels 失败: ${errText(error)}`);
		}
		const current = state?.thinkingLevel ?? this.runtime.load().thinking ?? this.cfg.pi.thinking ?? "未知";
		if (!wanted) {
			const lines = [`当前思考强度：${current}`];
			if (levels.length > 0) lines.push(`可选：${levels.join(" / ")}`);
			lines.push("", "用法：/thinking <级别>");
			await this.sendMarkdown(msg, lines.join("\n"));
			return;
		}
		const level = wanted.toLowerCase();
		if (levels.length > 0 && !levels.includes(level)) {
			await this.replyText(msg, `❌ 不支持的思考强度 ${level}，可选：${levels.join(" / ")}`);
			return;
		}
		try {
			await this.pi.setThinkingLevel(level);
			this.runtime.update({ thinking: level });
			await this.replyText(msg, `✅ 思考强度已切换为 ${level}`);
		} catch (error) {
			await this.replyText(msg, `❌ 切换思考强度失败：${errText(error)}`);
		}
	}

	private async handleCwdCommand(msg: NormalizedMessage, wanted: string): Promise<void> {
		const current = this.currentCwd();
		if (!wanted) {
			await this.replyText(msg, `当前工作目录：${current}`);
			return;
		}
		const target = path.resolve(current, expandHome(wanted));
		let stat: fs.Stats;
		try {
			stat = fs.statSync(target);
		} catch {
			await this.replyText(msg, `❌ 目录不存在：${target}`);
			return;
		}
		if (!stat.isDirectory()) {
			await this.replyText(msg, `❌ 不是目录：${target}`);
			return;
		}
		const roots = (this.cfg.pi.guardAllowRoots ?? []).map((root) => path.resolve(expandHome(root)));
		const insideRoots = roots.length === 0 || roots.some((root) => {
			const rel = path.relative(root, target);
			return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
		});
		if (!insideRoots) {
			await this.replyText(msg, `❌ 目录必须在允许的根目录内：${roots.join("、")}`);
			return;
		}
		if (target === path.resolve(current)) {
			await this.replyText(msg, `已经是当前工作目录：${target}`);
			return;
		}
		if (this.pi.isBusy) {
			await this.replyText(msg, "有任务在跑，先 /stop 或等它结束再切目录。");
			return;
		}
		const previous = this.runtime.load();
		try {
			await this.pi.restart({ cwd: target, sessionFile: undefined });
			this.runtime.update({ cwd: target });
			await this.replyText(msg, `✅ 工作目录已切换为 ${target}（已开新会话）`);
		} catch (error) {
			this.runtime.update({ cwd: previous.cwd ?? this.cfg.pi.cwd, sessionFile: previous.sessionFile });
			try {
				await this.pi.restart({ cwd: previous.cwd ?? this.cfg.pi.cwd, sessionFile: previous.sessionFile });
			} catch (rollbackError) {
				log.warn(`[agent] 回滚工作目录失败: ${errText(rollbackError)}`);
			}
			await this.replyText(msg, `❌ 切换工作目录失败：${errText(error)}`);
		}
	}

	private async handleScheduleCommand(msg: NormalizedMessage, args: string): Promise<void> {
		const trimmed = args.trim();
		const spaceIndex = trimmed.search(/\s/);
		const sub = (spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)).toLowerCase();
		const rest = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim();
		if (sub === "help") {
			await this.replyText(
				msg,
				"用法：\n/schedule list\n/schedule add <分 时 日 月 周> <任务描述>\n/schedule rm|delete <id>\n/schedule on|off <id>\n/schedule run <id>",
			);
			return;
		}
		if (!sub || sub === "list") {
			const entries = this.schedules.list();
			if (entries.length === 0) {
				await this.replyText(msg, "还没有定时任务。用法：/schedule add <cron> <任务描述>");
				return;
			}
			const lines = ["**定时任务**", ""];
			for (const entry of entries) {
				let next = "?";
				try {
					const at = nextRunAt(entry.cron, entry.lastRunAt ?? entry.createdAt);
					next = at ? formatTime(at) : "无";
				} catch {
					next = "cron 非法";
				}
				lines.push(
					`- \`${entry.id}\` ${entry.enabled ? "🟢" : "⚪"} \`${entry.cron}\` 下次 ${next}${entry.lastStatus ? ` · 上次 ${entry.lastStatus}` : ""}`,
				);
				lines.push(`  ${truncate(entry.prompt, 40)}`);
			}
			lines.push("", "用法：/schedule add <cron> <任务> · rm/on/off/run <id>");
			await this.sendMarkdown(msg, lines.join("\n"));
			return;
		}
		if (sub === "add") {
			if (!rest) {
				await this.replyText(msg, "用法：/schedule add <分 时 日 月 周> <任务描述>，或 /schedule add \"0 9 * * *\" <任务描述>");
				return;
			}
			let cron = "";
			let prompt = "";
			const quote = rest[0];
			if (quote === '"' || quote === "'" || quote === "`") {
				const end = rest.indexOf(quote, 1);
				if (end === -1) {
					await this.replyText(msg, "❌ cron 的引号没有闭合");
					return;
				}
				cron = rest.slice(1, end).trim();
				prompt = rest.slice(end + 1).trim();
			} else {
				const parts = rest.split(/\s+/);
				if (parts.length < 6) {
					await this.replyText(msg, "用法：/schedule add <分 时 日 月 周> <任务描述>");
					return;
				}
				cron = parts.slice(0, 5).join(" ");
				prompt = parts.slice(5).join(" ");
			}
			if (!prompt) {
				await this.replyText(msg, "❌ 缺少任务描述");
				return;
			}
			try {
				parseCron(cron);
			} catch (error) {
				await this.replyText(msg, `❌ cron 非法：${errText(error)}`);
				return;
			}
			const anchor = anchorOf(msg);
			const entry = this.schedules.add({
				cron,
				prompt,
				chatId: msg.chatId,
				anchor: anchor?.replyInThread ? { replyTo: anchor.replyTo, replyInThread: true } : undefined,
			});
			const next = nextRunAt(entry.cron, entry.createdAt);
			await this.replyText(
				msg,
				`✅ 已添加定时任务 \`${entry.id}\`：\`${entry.cron}\`${next ? `，下次 ${formatTime(next)}` : ""}`,
			);
			return;
		}
		if (sub === "rm" || sub === "delete" || sub === "on" || sub === "off" || sub === "run") {
			const id = rest.split(/\s+/)[0] ?? "";
			if (!id) {
				await this.replyText(msg, `用法：/schedule ${sub} <id>`);
				return;
			}
			if (sub === "rm" || sub === "delete") {
				await this.replyText(msg, this.schedules.remove(id) ? `🗑️ 已删除定时任务 ${id}` : `❌ 没有定时任务 ${id}`);
				return;
			}
			if (sub === "on" || sub === "off") {
				const enabled = sub === "on";
				await this.replyText(
					msg,
					this.schedules.setEnabled(id, enabled)
						? `✅ 定时任务 ${id} 已${enabled ? "启用" : "停用"}`
						: `❌ 没有定时任务 ${id}`,
				);
				return;
			}
			const entry = this.schedules.get(id);
			if (!entry) {
				await this.replyText(msg, `❌ 没有定时任务 ${id}`);
				return;
			}
			this.enqueueSchedule(entry);
			await this.replyText(msg, `▶️ 已触发定时任务 ${id}`);
			return;
		}
		await this.replyText(msg, "用法：/schedule list | add <cron> <任务> | rm/on/off/run <id>");
	}

	private enqueueSchedule(entry: ScheduleEntry): void {
		const synthetic = {
			messageId: entry.anchor?.replyTo ?? `schedule-${entry.id}-${Date.now()}`,
			chatId: entry.chatId,
			chatType: "p2p",
			senderId: "",
			content: entry.prompt,
			resources: [],
			threadId: entry.anchor?.replyInThread ? entry.anchor.replyTo : undefined,
			mentionAll: false,
			mentionedBot: false,
		} as unknown as NormalizedMessage;
		log.info(`[schedule] 触发任务 ${entry.id} chat=${entry.chatId}: ${truncate(entry.prompt, 60)}`);
		this.enqueue(synthetic, entry.prompt, `⏳ 定时任务 ${entry.id} 开始执行…`);
	}

	private async sendStatus(msg: NormalizedMessage): Promise<void> {
		let state: any = undefined;
		try {
			state = await this.pi.getState();
		} catch (error) {
			log.warn(`[agent] get_state 失败: ${errText(error)}`);
		}
		const model = state?.model ? `${state.model.provider}/${state.model.id}` : "未知";
		const lines = [
			"**Agent 状态**",
			`- 模型：${model}`,
			`- 思考强度：${state?.thinkingLevel ?? "?"}`,
			`- 工作目录：${this.currentCwd()}`,
			`- 正在跑：${this.pi.isBusy ? "是" : "否"}`,
			`- 排队任务：${this.queueDepth}`,
			`- 消息数：${state?.messageCount ?? "?"}`,
			`- 会话文件：${state?.sessionFile ?? "?"}`,
			`- 定时任务：${this.schedules.list().length} 条`,
		];
		await this.sendMarkdown(msg, lines.join("\n"));
	}

	// ── 扩展 UI（确认卡片 / 文本输入）──────────────────────────

	private async onUiRequest(req: UiRequest): Promise<void> {
		const dialog = req.method === "confirm" || req.method === "select" || req.method === "input" || req.method === "editor";
		const chatId = this.activeChatId;
		// 卡片/提示跟着本轮对话的位置走：用户在主会话问就平铺（否则藏进话题里看不见），
		// 用户在话题里问就回同一个话题（否则卡片跑到主会话去）。
		const opts = this.activeAnchor;

		if (!dialog) {
			// notify 值得转；其余 setStatus/setWidget 之类在飞书里没意义
			if (req.method === "notify" && req.message) {
				if (chatId) await this.sendText(chatId, `🔔 ${req.message}`, opts);
				else log.debug(`[ui] ${req.message}`);
			} else {
				log.debug(`[ui] 忽略 ${req.method}`);
			}
			return;
		}

		if (!chatId) {
			log.warn(`[ui] ${req.method} 请求没有活动对话，自动拒绝`);
			this.pi.respondUi(req.id, { cancelled: true });
			return;
		}
		const title = req.title ?? "Agent 需要你确认";
		const timeoutMs = typeof req.timeout === "number" && req.timeout > 0 ? req.timeout : undefined;

		try {
			if (req.method === "confirm") {
				const body = [title, req.message].filter(Boolean).join("\n\n");
				const card = confirmCard({
					title: "⚠️ 需要你确认",
					body,
					buttons: [
						{ label: "✅ 允许", type: "primary", value: { k: "ui", id: req.id, v: true } },
						{ label: "⛔ 拒绝", type: "danger", value: { k: "ui", id: req.id, v: false } },
					],
					footer: timeoutMs ? `${Math.round(timeoutMs / 1000)} 秒内不点，按拒绝处理；也可以直接回「允许」/「拒绝」` : "也可以直接回「允许」/「拒绝」",
				});
				const sent = await this.channel.send(chatId, { card }, opts);
				log.info(`[ui] 已发确认卡片 ${sent.messageId}（请求 ${req.id}）`);
				this.trackPending({
					id: req.id,
					kind: "confirm",
					chatId,
					messageId: sent.messageId,
					title: "⚠️ 需要你确认",
					body,
					options: ["允许", "拒绝"],
					createdAt: Date.now(),
					timer: this.expiry(req),
				});
				return;
			}

			if (req.method === "select") {
				const options = (req.options ?? []).slice(0, 5);
				const body = [title, `可选：${(req.options ?? []).map((o, i) => `${i + 1}. ${o}`).join(" / ")}`]
					.filter(Boolean)
					.join("\n\n");
				if (options.length === 0) {
					await this.sendText(chatId, `${title}\n\n（没有可选项，已按取消处理）`, opts);
					this.pi.respondUi(req.id, { cancelled: true });
					return;
				}
				const card = confirmCard({
					title: "❓ 需要你选一个",
					body,
					buttons: options.map((option, index) => ({
						label: truncate(option, 20) || `选项 ${index + 1}`,
						type: index === 0 ? "primary" : "default",
						value: { k: "ui", id: req.id, v: option },
					})),
					footer: timeoutMs ? `${Math.round(timeoutMs / 1000)} 秒内不选按取消处理；也可以回数字` : "也可以回数字",
				});
				const sent = await this.channel.send(chatId, { card }, opts);
				log.info(`[ui] 已发选择题卡片 ${sent.messageId}（请求 ${req.id}）`);
				this.trackPending({
					id: req.id,
					kind: "select",
					chatId,
					messageId: sent.messageId,
					title: "❓ 需要你选一个",
					body,
					options: req.options ?? [],
					createdAt: Date.now(),
					timer: this.expiry(req),
				});
				return;
			}

			if (req.method === "input" || req.method === "editor") {
				const extra = req.method === "input" && req.placeholder ? `\n示例：${req.placeholder}` : "";
				await this.sendText(chatId, `⌨️ ${title}${extra}\n\n直接回一条文字就行。`, opts);
				this.trackPending({
					id: req.id,
					kind: "text",
					chatId,
					title,
					body: title,
					createdAt: Date.now(),
					timer: this.expiry(req),
				});
				return;
			}

			// 理论上不会到这里（dialog 已穷举）
			log.debug(`[ui] 忽略 ${req.method}`);
		} catch (error) {
			log.error(`[ui] 处理 ${req.method} 失败: ${errText(error)}`);
			this.pi.respondUi(req.id, { cancelled: true });
		}
	}

	private expiry(req: UiRequest): NodeJS.Timeout | undefined {
		const timeoutMs = typeof req.timeout === "number" && req.timeout > 0 ? req.timeout : undefined;
		if (!timeoutMs) return undefined;
		const timer = setTimeout(() => this.pendingUi.delete(req.id), timeoutMs + UI_SAFETY_MS);
		timer.unref?.();
		return timer;
	}

	private trackPending(pending: PendingUi): void {
		this.pendingUi.set(pending.id, pending);
	}

	private tryResolvePendingText(msg: NormalizedMessage, text: string): boolean {
		for (const [id, pending] of this.pendingUi) {
			if (pending.chatId !== msg.chatId) continue;
			const lower = text.toLowerCase();

			if (pending.kind === "text") {
				this.resolvePending(id, pending, undefined, { value: text }, `已输入：${truncate(text, 80)}`);
				return true;
			}

			if (pending.kind === "confirm") {
				if (/^(y|yes|允许|同意|确认|ok|allow|1)$/i.test(lower)) {
					this.resolvePending(id, pending, undefined, { confirmed: true }, "✅ 允许");
					return true;
				}
				if (/^(n|no|拒绝|不许|取消|deny|2)$/i.test(lower)) {
					this.resolvePending(id, pending, undefined, { confirmed: false }, "⛔ 拒绝");
					return true;
				}
				continue;
			}

			const options = pending.options ?? [];
			const numeric = Number(text.replace(/[.、)\s]/g, ""));
			if (Number.isInteger(numeric) && numeric >= 1 && numeric <= options.length) {
				const choice = options[numeric - 1]!;
				this.resolvePending(id, pending, undefined, { value: choice }, `已选择：${choice}`);
				return true;
			}
			const hit = options.find((option) => option.toLowerCase() === lower || lower.includes(option.toLowerCase()));
			if (hit) {
				this.resolvePending(id, pending, undefined, { value: hit }, `已选择：${hit}`);
				return true;
			}
		}
		return false;
	}

	private resolvePending(
		id: string,
		pending: PendingUi,
		_card: undefined,
		payload: Record<string, unknown>,
		decision: string,
	): void {
		if (pending.timer) clearTimeout(pending.timer);
		this.pendingUi.delete(id);
		this.pi.respondUi(id, payload);
		if (pending.messageId) {
			const denied = decision.includes("拒绝") || decision.includes("取消");
			void this.channel
				.updateCard(
					pending.messageId,
					decidedCard({
						title: pending.title,
						body: pending.body,
						decision,
						template: denied ? "red" : "green",
					}),
				)
				.catch((error) => log.warn(`[ui] 更新卡片失败: ${errText(error)}`));
		}
	}

	private async onCardAction(evt: CardActionEvent): Promise<void> {
		log.info(`[ui] 收到卡片点击 msg=${evt.messageId} 来自=${evt.operator.openId}`);
		if (!this.isOwner(evt.operator.openId)) {
			log.warn(`[ui] 非白名单用户 ${evt.operator.openId} 点了卡片，已忽略`);
			return;
		}
		const value = evt.action.value as { k?: string; id?: string; v?: unknown } | undefined;
		if (!value || value.k !== "ui" || !value.id) return;

		const pending = this.pendingUi.get(value.id);
		if (!pending) {
			await this.channel
				.updateCard(
					evt.messageId,
					decidedCard({
						title: "⏰ 请求已过期",
						body: "这条确认已经超时或处理过了。",
						decision: "未处理",
						template: "grey",
					}),
				)
				.catch(() => undefined);
			return;
		}

		if (pending.kind === "confirm") {
			this.resolvePending(pending.id, pending, undefined, { confirmed: value.v === true }, value.v === true ? "✅ 允许" : "⛔ 拒绝");
			return;
		}
		if (pending.kind === "select") {
			const choice = String(value.v ?? "");
			this.resolvePending(pending.id, pending, undefined, { value: choice }, `已选择：${choice}`);
			return;
		}
		// 文本输入类：卡片不应该出现按钮
		this.resolvePending(pending.id, pending, undefined, { cancelled: true }, "已取消");
	}

	// ── 发送辅助 ────────────────────────────────────────────

	private async replyAndGetId(msg: NormalizedMessage, text: string): Promise<string | undefined> {
		try {
			const res = await this.channel.send(msg.chatId, { text }, anchorOf(msg));
			return res.messageId;
		} catch (error) {
			log.warn(`[feishu] 回执发送失败: ${errText(error)}`);
			return undefined;
		}
	}

	/** 跟着用户这条消息的位置回（话题 or 主会话）。 */
	private async replyText(msg: NormalizedMessage, text: string): Promise<void> {
		await this.sendText(msg.chatId, text, anchorOf(msg));
	}

	private async sendText(chatId: string, text: string, opts?: ReplyAnchor): Promise<void> {
		try {
			await this.channel.send(chatId, { text }, opts);
		} catch (error) {
			if (opts) {
				log.warn(`[feishu] 带锚点发送文本失败，降级为直接发送: ${errText(error)}`);
				try {
					await this.channel.send(chatId, { text });
					return;
				} catch (fallbackError) {
					log.warn(`[feishu] 发送文本失败: ${errText(fallbackError)}`);
					return;
				}
			}
			log.warn(`[feishu] 发送文本失败: ${errText(error)}`);
		}
	}

	private async sendMarkdown(msg: NormalizedMessage, markdown: string): Promise<void> {
		const anchor = anchorOf(msg);
		try {
			await this.channel.send(msg.chatId, { markdown }, anchor);
		} catch (error) {
			if (anchor) {
				log.warn(`[feishu] 带锚点发送结果失败，降级为直接发送: ${errText(error)}`);
				try {
					await this.channel.send(msg.chatId, { markdown });
					return;
				} catch (fallbackError) {
					log.warn(`[feishu] 发送结果失败: ${errText(fallbackError)}`);
					return;
				}
			}
			log.warn(`[feishu] 发送结果失败: ${errText(error)}`);
		}
	}

	/** Progress 用：编辑回执消息（text 类型才能原地改）。返回结果让调用方决定是否切换成新消息。 */
	async editText(messageId: string, text: string): Promise<EditOutcome> {
		try {
			await this.channel.editMessage(messageId, text);
			return "edited";
		} catch (error) {
			if (isEditExhausted(error)) return "exhausted";
			log.debug(`[feishu] 编辑进度失败: ${errText(error)}`);
			return "failed";
		}
	}

	/** 编辑额度用尽后的兜底：直接发一条新消息，而不是原地编辑。 */
	async sendFallback(chatId: string, text: string, anchor?: ReplyAnchor): Promise<void> {
		await this.sendText(chatId, text, anchor);
	}
}

/** 记住最近处理过的消息 id（有上限，老的自动丢）。 */
class IdRing {
	private readonly ids = new Set<string>();
	private readonly order: string[] = [];

	constructor(private readonly max = 2000) {}

	has(id: string): boolean {
		return this.ids.has(id);
	}

	add(id: string): void {
		if (!id || this.ids.has(id)) return;
		this.ids.add(id);
		this.order.push(id);
		if (this.order.length > this.max) {
			const old = this.order.shift();
			if (old) this.ids.delete(old);
		}
	}
}

/**
 * 回复锚点：用户在哪说，bot 就在哪回。
 * 话题里的消息回进同一个话题（否则卡片跑到主会话）；主会话的消息平铺回去（否则卡片藏进话题里看不见）。
 */
function formatTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type ReplyAnchor = { replyTo: string; replyInThread: true } | undefined;

function anchorOf(
	msg: Pick<NormalizedMessage, "messageId" | "threadId" | "rootId">,
): ReplyAnchor {
	// 只看 threadId/rootId：parent_id（引用回复）不算话题，引用回复应该留在主会话。
	return msg.threadId || msg.rootId ? { replyTo: msg.messageId, replyInThread: true } : undefined;
}

/** 域名配置：feishu/lark 用 SDK 枚举，其它当作完整 base URL。 */
function resolveDomain(domain: string): Domain | string {
	const lowered = domain.trim().toLowerCase();
	if (lowered === "feishu") return Domain.Feishu;
	if (lowered === "lark") return Domain.Lark;
	return domain.trim();
}

/** 把一轮 Agent 执行过程渲染成一条会原地刷新的进度文本。 */
class Progress {
	private readonly startedAt = Date.now();
	private readonly activities: ToolActivity[] = [];
	private tail = "";
	private notices: string[] = [];
	private timer: NodeJS.Timeout | undefined;
	private lastBody = "";
	private editCount = 0;
	private exhausted = false;
	/** 本轮已收尾。收尾后任何「在飞」的编辑都不允许再重新排期，否则回执永远停在「⏳ 处理中」。 */
	private done = false;
	/** 正在飞的那次编辑，finish() 要等它落地再写总结，避免被旧进度盖回去。 */
	private pendingEdit: Promise<unknown> | undefined;

	constructor(
		private readonly bridge: Bridge,
		private readonly messageId: string | undefined,
		private readonly chatId: string,
		private readonly anchor: ReplyAnchor,
		private readonly intervalMs: number = PROGRESS_INTERVAL_MS,
	) {
		if (this.messageId) this.schedule();
	}

	/** 编辑次数越多间隔越长，尽量把 20 次编辑额度用到更长的任务上。 */
	private schedule(): void {
		if (!this.messageId || this.exhausted || this.done) return;
		const cap = Math.round(this.intervalMs * PROGRESS_BACKOFF_CAP);
		const delay = Math.min(this.intervalMs * 2 ** this.editCount, cap);
		this.timer = setTimeout(() => void this.flush(), delay);
		this.timer.unref?.();
	}

	onDelta(delta: string): void {
		this.tail = `${this.tail}${delta}`.slice(-500);
	}

	onToolStart(activity: ToolActivity): void {
		this.activities.push(activity);
		if (this.activities.length > 12) this.activities.shift();
		this.tail = "";
	}

	onToolEnd(_toolName: string, isError: boolean): void {
		if (isError) this.notices.push("上一步工具报错");
	}

	onNotice(text: string): void {
		this.notices.push(text);
		if (this.notices.length > 4) this.notices.shift();
	}

	render(): string {
		const seconds = Math.round((Date.now() - this.startedAt) / 1000);
		const lines = [`⏳ 处理中 · ${seconds}s · ${this.activities.length} 步`];
		for (const activity of this.activities.slice(-3)) {
			lines.push(`🔧 ${activity.toolName}: ${truncate(activity.summary, 90)}`);
		}
		const notice = this.notices.at(-1);
		if (notice) lines.push(`⚠️ ${truncate(notice, 120)}`);
		if (this.tail.trim()) lines.push(`💬 …${this.tail.trim().slice(-400)}`);
		return lines.join("\n");
	}

	async flush(): Promise<void> {
		if (!this.messageId || this.exhausted || this.done) return;
		const body = this.render();
		if (body !== this.lastBody) {
			this.lastBody = body;
			const edit = this.bridge.editText(this.messageId, body);
			this.pendingEdit = edit;
			const outcome = await edit;
			this.pendingEdit = undefined;
			// 等编辑回来的时候本轮可能已经收尾了，这时绝不能再动这条消息。
			if (this.done) return;
			if (outcome === "edited") {
				this.editCount += 1;
			} else if (outcome === "exhausted") {
				this.exhausted = true;
				// 额度用尽：发一条新消息说明还在跑，之后的进度/结果也改用新消息。
				await this.bridge.sendFallback(this.chatId, body, this.anchor);
				return;
			}
		}
		this.schedule();
	}

	stop(): void {
		this.done = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	async finish(summary: string): Promise<void> {
		this.stop();
		if (!this.messageId) return;
		if (this.pendingEdit) await this.pendingEdit.catch(() => undefined);
		if (this.exhausted) {
			await this.bridge.sendFallback(this.chatId, summary, this.anchor);
			return;
		}
		const outcome = await this.bridge.editText(this.messageId, summary);
		if (outcome === "exhausted") {
			await this.bridge.sendFallback(this.chatId, summary, this.anchor);
		}
	}
}
