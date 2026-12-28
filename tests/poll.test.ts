import assert from "node:assert/strict";
import { test } from "node:test";
import { Bridge, type LarkLike } from "../src/bridge.ts";
import type { Config } from "../src/config.ts";
import { setLogLevel } from "../src/log.ts";
import type { PiLike, RunHandlers, RunResult } from "../src/pi.ts";
import { ChatPoller, toNormalized, type ChatKind, type ListedMessage } from "../src/poll.ts";

setLogLevel("error");

const OWNER = "ou_owner";
const CHAT = "oc_chat";

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** 一条用户文本消息（形状照 im.v1.message.list 的真实返回抄）。 */
function item(overrides: Partial<ListedMessage> = {}): ListedMessage {
	return {
		message_id: "om_a",
		chat_id: CHAT,
		chat_type: "p2p",
		msg_type: "text",
		deleted: false,
		create_time: "1000",
		body: { content: JSON.stringify({ text: "任务" }) },
		sender: { id: OWNER, id_type: "open_id", sender_type: "user" },
		...overrides,
	};
}

class FakeChannel implements LarkLike {
	botIdentity = { name: "test-bot", openId: "ou_bot" };
	sent: { chatId: string; content: any }[] = [];
	items: ListedMessage[] = [];
	listCalls = 0;
	private handlers = new Map<string, ((payload: any) => void)[]>();

	rawClient = {
		im: {
			v1: {
				message: {
					list: async () => {
						this.listCalls += 1;
						return { data: { items: this.items } };
					},
				},
			},
		},
	};

	on(event: string, handler: (payload: any) => void): void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
	}

	emit(event: string, payload: any): void {
		for (const handler of this.handlers.get(event) ?? []) handler(payload);
	}

	async send(chatId: string, content: any) {
		this.sent.push({ chatId, content });
		return { messageId: `m${this.sent.length}` };
	}

	async editMessage() {}
	async updateCard() {}
	async connect() {}
	async disconnect() {}

	texts(): string[] {
		return this.sent.filter((m) => typeof m.content.text === "string").map((m) => m.content.text);
	}
}

class FakePi implements PiLike {
	isBusy = false;
	runs: string[] = [];
	private handlers = new Map<string, ((payload: any) => void)[]>();

	on(event: string, listener: (payload: any) => void): void {
		const list = this.handlers.get(event) ?? [];
		list.push(listener);
		this.handlers.set(event, list);
	}

	async run(message: string, _handlers: RunHandlers = {}): Promise<RunResult> {
		this.runs.push(message);
		return { handled: false, aborted: false, text: `回答：${message}`, toolCalls: 0, errors: [], durationMs: 10 };
	}

	async abort() {}
	async newSession() {}
	async getState() {
		return {};
	}
	async switchSession() {}
	async setModel() {}
	async getAvailableModels() {
		return [];
	}
	async setThinkingLevel() {}
	async getAvailableThinkingLevels() {
		return [];
	}
	async restart() {}
	respondUi() {}
}

function config(overrides: Record<string, unknown> = {}): Config {
	return {
		envFile: "/tmp/test.env",
		probeMode: false,
		feishu: { appId: "cli_x", appSecret: "s", domain: "feishu", ownerOpenIds: [OWNER], groupAllowlist: [] },
		pi: {
			bin: "pi",
			cwd: "/tmp",
			sessionDir: "/tmp/sessions",
			extraArgs: [],
			guardExtension: "/tmp/guard.ts",
			guardTimeoutSec: 300,
			guardAllowRoots: ["/tmp"],
		},
		// stateFile 留空：测试不落盘
		poll: { intervalMs: 0, stateFile: "", seed: [] },
		logLevel: "error",
		...overrides,
	} as unknown as Config;
}

// ── toNormalized ────────────────────────────────────────────

test("toNormalized：私聊文本 → 能直接喂给 bridge", () => {
	const msg = toNormalized(item({ thread_id: "omt_1", root_id: "om_root" }), ["ou_bot", "cli_x"]);
	assert.ok(msg);
	assert.equal(msg?.chatId, CHAT);
	assert.equal(msg?.messageId, "om_a");
	assert.equal(msg?.senderId, OWNER);
	assert.equal(msg?.chatType, "p2p");
	assert.equal(msg?.content, "任务");
	assert.equal(msg?.threadId, "omt_1");
	assert.equal(msg?.rootId, "om_root");
	assert.equal(msg?.createTime, 1000);
});

test("toNormalized：机器人的消息、非文本、已删除、群里没 @ 机器人 都跳过", () => {
	assert.equal(toNormalized(item({ sender: { id: "cli_x", sender_type: "app" } })), undefined, "机器人自己发的");
	assert.equal(toNormalized(item({ msg_type: "post" })), undefined, "非文本");
	assert.equal(toNormalized(item({ deleted: true })), undefined, "已删除");
	assert.equal(
		toNormalized(item({ chat_type: "group" }), ["ou_bot"]),
		undefined,
		"群里没 @ 机器人，仍按 requireMention 跳过",
	);
	const mentioned = toNormalized(
		item({
			chat_type: "group",
			body: { content: JSON.stringify({ text: "@_user_1 看下磁盘" }) },
			mentions: [{ id: "ou_bot", id_type: "open_id", key: "@_user_1" }],
		}),
		["ou_bot"],
	);
	assert.equal(mentioned?.chatType, "group");
	assert.equal(mentioned?.content, "看下磁盘", "去掉 @ 占位符");
});

test("toNormalized：群里话题内的消息免 @，主会话仍然要 @", () => {
	const inThread = toNormalized(item({ chat_type: "group", thread_id: "omt_1" }), ["ou_bot"]);
	assert.ok(inThread, "话题里的追问不该被丢掉");
	assert.equal(inThread?.chatType, "group");
	assert.equal(inThread?.threadId, "omt_1");
	assert.equal(inThread?.mentionedBot, false, "确实没 @ 到机器人");
	assert.equal(inThread?.content, "任务");

	const onlyRoot = toNormalized(item({ chat_type: "group", root_id: "om_root" }), ["ou_bot"]);
	assert.ok(onlyRoot, "只有 root_id 的也算在话题里");

	assert.equal(toNormalized(item({ chat_type: "group" }), ["ou_bot"]), undefined, "群主会话没 @ 仍跳过");
	assert.equal(
		toNormalized(item({ chat_type: "group", thread_id: "omt_1" }), ["ou_bot"], "always"),
		undefined,
		"FEISHU_GROUP_MENTION=always 时话题内也要 @",
	);
});

// ── ChatPoller ──────────────────────────────────────────────

test("ChatPoller：群话题里没 @ 的消息也会补收（always 模式不补）", async () => {
	const delivered: string[] = [];
	const chats = () => new Map<string, ChatKind>([["oc_group", "group"]]);
	let clock = 1000;
	const poller = new ChatPoller({
		listRecent: async () => [item({ message_id: "om_t", chat_type: "group", thread_id: "omt_1", create_time: `${clock}` })],
		deliver: (msg) => {
			delivered.push(msg.messageId);
			return true;
		},
		chats,
		botIds: () => ["ou_bot"],
		intervalMs: 10,
	});
	await poller.pollOnce(); // 基线
	clock = 2000;
	await poller.pollOnce();
	assert.deepEqual(delivered, ["om_t"]);

	const strict: string[] = [];
	let strictClock = 1000;
	const strictPoller = new ChatPoller({
		listRecent: async () => [
			item({ message_id: "om_s", chat_type: "group", thread_id: "omt_1", create_time: `${strictClock}` }),
		],
		deliver: (msg) => {
			strict.push(msg.messageId);
			return true;
		},
		chats,
		botIds: () => ["ou_bot"],
		groupMention: "always",
		intervalMs: 10,
	});
	await strictPoller.pollOnce();
	strictClock = 2000;
	await strictPoller.pollOnce();
	assert.deepEqual(strict, [], "always 模式下没 @ 就不补收");
});

test("ChatPoller：第一轮只记基线，不把历史消息当新任务重跑", async () => {
	const delivered: string[] = [];
	const list = [item({ message_id: "om_old", create_time: "5000" })];
	const chats = new Map<string, ChatKind>([[CHAT, "p2p"]]);
	const poller = new ChatPoller({
		listRecent: async () => list,
		deliver: (msg) => {
			delivered.push(msg.messageId);
			return true;
		},
		chats: () => chats,
		intervalMs: 10,
	});

	await poller.pollOnce();
	assert.deepEqual(delivered, [], "第一轮不该投递历史消息");

	list.unshift(item({ message_id: "om_new", create_time: "6000" }));
	await poller.pollOnce();
	assert.deepEqual(delivered, ["om_new"], "基线之后的新消息才补收");
});

test("ChatPoller：deliver 说“处理过了”就不算补收，也不重复计数", async () => {
	let caught = 0;
	const poller = new ChatPoller({
		listRecent: async () => [item({ create_time: "7000" })],
		deliver: () => {
			caught += 1;
			return false;
		},
		chats: () => new Map<string, ChatKind>([[CHAT, "p2p"]]),
		intervalMs: 10,
	});
	await poller.pollOnce(); // 建基线
	await poller.pollOnce(); // 没有新消息
	assert.equal(caught, 0);
});

// ── Bridge 集成 ─────────────────────────────────────────────

function mount(intervalMs: number) {
	const channel = new FakeChannel();
	const pi = new FakePi();
	const bridge = new Bridge(
		config({ poll: { intervalMs, stateFile: "", seed: [`${CHAT}:p2p`] } }),
		pi,
		channel,
	);
	return { channel, pi, bridge };
}

test("补漏轮询：事件送到的消息不会再被补发第二次", async () => {
	const { channel, pi, bridge } = mount(10);
	await bridge.start();

	channel.emit("message", { chatId: CHAT, messageId: "om_a", senderId: OWNER, chatType: "p2p", content: "任务" });
	await tick(60);
	assert.deepEqual(pi.runs, ["任务"]);

	// 同一条消息出现在列表里（事件送过，但轮询也不该再跑一遍）
	channel.items = [item({ message_id: "om_a", create_time: `${Date.now()}` })];
	await tick(80);
	assert.deepEqual(pi.runs, ["任务"], "不能重复执行");
	await bridge.stop();
});

test("补漏轮询：事件丢了的消息会被补回来并真的执行", async () => {
	const { channel, pi, bridge } = mount(10);
	await bridge.start();
	await tick(40); // 第一轮：记基线（空会话）

	channel.items = [
		item({
			message_id: "om_lost",
			create_time: `${Date.now()}`,
			body: { content: JSON.stringify({ text: "丢了的那条" }) },
		}),
	];
	await tick(100);

	assert.deepEqual(pi.runs, ["丢了的那条"], "轮询应该把事件没送到的消息补回来");
	assert.ok(channel.texts().some((t) => /收到/.test(t)), "补收的消息也要有回执");
	await bridge.stop();
});

test("ChatPoller：没有读权限的会话只报一次，之后不再拉", async () => {
	let calls = 0;
	const poller = new ChatPoller({
		listRecent: async () => {
			calls += 1;
			throw { response: { data: { code: 230027, msg: "need scope: im:message.group_msg" } } };
		},
		deliver: () => true,
		chats: () => new Map<string, ChatKind>([["oc_group", "group"]]),
		intervalMs: 10,
	});

	await poller.pollOnce();
	await poller.pollOnce();
	await poller.pollOnce();
	assert.equal(calls, 1, "权限错误不应每轮重试");
});

test("ChatPoller：其它错误照常重试（下一轮还会拉）", async () => {
	let calls = 0;
	const poller = new ChatPoller({
		listRecent: async () => {
			calls += 1;
			throw new Error("network down");
		},
		deliver: () => true,
		chats: () => new Map<string, ChatKind>([[CHAT, "p2p"]]),
		intervalMs: 10,
	});

	await poller.pollOnce();
	await poller.pollOnce();
	assert.equal(calls, 2, "普通网络错误应该继续重试");
});

test("toNormalized：图片/文件消息也补收，带上下载用的 file_key", () => {
	const image = toNormalized(
		item({
			message_id: "om_img",
			msg_type: "image",
			body: { content: JSON.stringify({ image_key: "img_v2_1" }) },
		}),
	);
	assert.deepEqual(image?.resources, [{ type: "image", fileKey: "img_v2_1" }]);
	assert.equal(image?.content, "", "图片没有文字，靠 resources 交给 bridge 落盘");
	assert.equal(image?.rawContentType, "image");

	const file = toNormalized(
		item({
			message_id: "om_file",
			msg_type: "file",
			body: { content: JSON.stringify({ file_key: "file_v2_1", file_name: "报表.pdf" }) },
		}),
	);
	assert.deepEqual(file?.resources, [{ type: "file", fileKey: "file_v2_1", fileName: "报表.pdf" }]);

	assert.equal(
		toNormalized(item({ msg_type: "image", body: { content: "{}" } })),
		undefined,
		"没有 file_key 的图片没法下载，跳过",
	);
	assert.equal(toNormalized(item({ msg_type: "sticker" })), undefined, "表情包等其它类型仍跳过");
});
