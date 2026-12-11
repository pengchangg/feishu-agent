import assert from "node:assert/strict";
import { test } from "node:test";
import { Bridge, type LarkLike } from "../src/bridge.ts";
import type { Config } from "../src/config.ts";
import { setLogLevel } from "../src/log.ts";
import type { PiLike, RunHandlers, RunResult } from "../src/pi.ts";

setLogLevel("error");

const OWNER = "ou_owner";
const OWNER_CFG = {
	envFile: "/tmp/test.env",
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
	logLevel: "error",
} as unknown as Config;

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeChannel implements LarkLike {
	botIdentity = { name: "test-bot", openId: "ou_bot" };
	sent: { chatId: string; content: any; opts?: any; messageId: string }[] = [];
	edits: { messageId: string; text: string }[] = [];
	updatedCards: { messageId: string; card: any }[] = [];
	/** `im.v1.message.get` 返回的被引用消息；设为 error 就模拟没权限。 */
	quoted: any = {
		message_id: "om_parent",
		msg_type: "text",
		body: { content: JSON.stringify({ text: "磁盘告警：/ 用到 92%" }) },
		sender: { id: "ou_stranger", id_type: "open_id", sender_type: "user" },
	};
	quoteError: any = undefined;
	quoteCalls: string[] = [];
	/** 模拟飞书单条消息编辑上限：编辑第 N+1 次时抛“不能再编辑”错误。默认 Infinity 不抛。 */
	editLimit = Infinity;
	/** 模拟编辑接口的延迟（毫秒），用来造出“收尾时还有一次编辑在飞”的场景。 */
	editDelayMs = 0;
	private editAttempts = 0;
	private handlers = new Map<string, ((payload: any) => void)[]>();
	private seq = 0;

	on(event: string, handler: (payload: any) => void): void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
	}

	emit(event: string, payload: any): void {
		for (const handler of this.handlers.get(event) ?? []) handler(payload);
	}

	async send(chatId: string, content: any, opts?: any) {
		const messageId = `m${++this.seq}`;
		this.sent.push({ chatId, content, opts, messageId });
		return { messageId };
	}

	async editMessage(messageId: string, text: string) {
		this.editAttempts += 1;
		if (this.editDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.editDelayMs));
		if (this.editAttempts > this.editLimit) {
			throw { code: 230001, msg: "The message has reached the number of times it can be edited." };
		}
		this.edits.push({ messageId, text });
	}

	async updateCard(messageId: string, card: any) {
		this.updatedCards.push({ messageId, card });
	}

	async connect() {}
	async disconnect() {}

	rawClient = {
		im: {
			v1: {
				message: {
					get: async ({ path }: any) => {
						this.quoteCalls.push(path.message_id);
						if (this.quoteError) throw this.quoteError;
						return { data: { items: this.quoted ? [this.quoted] : [] } };
					},
				},
			},
		},
	};

	texts(): string[] {
		return this.sent.filter((m) => typeof m.content.text === "string").map((m) => m.content.text);
	}

	markdowns(): string[] {
		return this.sent.filter((m) => typeof m.content.markdown === "string").map((m) => m.content.markdown);
	}

	cards(): any[] {
		return this.sent.filter((m) => m.content.card).map((m) => m.content.card);
	}

	/** 发出卡片的完整信封（看 opts 里有没有 replyTo）。 */
	cardEnvelopes(): { chatId: string; content: any; opts?: any; messageId: string }[] {
		return this.sent.filter((m) => m.content.card);
	}
}

class FakePi implements PiLike {
	isBusy = false;
	runs: string[] = [];
	responses: Record<string, any>[] = [];
	aborts = 0;
	resets = 0;
	nextRun: (message: string, handlers: RunHandlers) => Promise<RunResult> = async () => result("收到");
	private handlers = new Map<string, ((payload: any) => void)[]>();

	on(event: string, listener: (payload: any) => void): void {
		const list = this.handlers.get(event) ?? [];
		list.push(listener);
		this.handlers.set(event, list);
	}

	emit(event: string, payload: any): void {
		for (const handler of this.handlers.get(event) ?? []) handler(payload);
	}

	async run(message: string, handlers: RunHandlers = {}): Promise<RunResult> {
		this.runs.push(message);
		this.isBusy = true;
		try {
			return await this.nextRun(message, handlers);
		} finally {
			this.isBusy = false;
		}
	}

	async abort() {
		this.aborts += 1;
	}

	async newSession() {
		this.resets += 1;
	}

	async getState() {
		return { model: { provider: "homelab", id: "test-model" }, messageCount: 7, sessionFile: "/tmp/s.jsonl" };
	}

	respondUi(id: string, payload: Record<string, unknown>) {
		this.responses.push({ id, ...payload });
	}
}

function result(text: string, overrides: Partial<RunResult> = {}): RunResult {
	return { handled: false, aborted: false, text, toolCalls: 1, errors: [], durationMs: 1000, ...overrides };
}

function message(content: string, senderId = OWNER) {
	return { chatId: "oc_chat", messageId: "om_1", senderId, content } as any;
}

async function mount(options: { nextRun?: FakePi["nextRun"] } = {}) {
	const channel = new FakeChannel();
	const pi = new FakePi();
	if (options.nextRun) pi.nextRun = options.nextRun;
	const bridge = new Bridge(OWNER_CFG, pi, channel);
	await bridge.start();
	return { channel, pi, bridge };
}

test("非白名单用户的消息被静默忽略", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", message("帮我看下磁盘", "ou_stranger"));
	await tick();
	assert.equal(pi.runs.length, 0);
	assert.equal(channel.sent.length, 0);
});

test("owner 的任务：回执 → 进度 → 结果", async () => {
	const { channel, pi } = await mount({
		nextRun: async (_m, handlers) => {
			handlers.onToolStart?.({ toolName: "bash", summary: "ls -la", at: Date.now() });
			handlers.onDelta?.("正在看目录…");
			return result("目录里有 3 个文件");
		},
	});

	channel.emit("message", message("看下当前目录"));
	await tick(60);

	assert.deepEqual(pi.runs, ["看下当前目录"]);
	assert.match(channel.texts()[0] ?? "", /收到/);
	assert.ok(channel.edits.some((e) => /✅ 完成/.test(e.text)), "应有完成回执");
	assert.ok(channel.markdowns().some((m) => m.includes("目录里有 3 个文件")), "应把结果发回去");
});

test("编辑额度用尽后：结果改用新消息送达，而不是丢在原地编辑里", async () => {
	const channel = new FakeChannel();
	channel.editLimit = 0; // 第一次编辑就撞上飞书的 20 次上限
	const pi = new FakePi();
	pi.nextRun = async () => result("这是答案正文");
	const bridge = new Bridge(OWNER_CFG, pi, channel);
	await bridge.start();

	channel.emit("message", message("跑个任务"));
	await tick(60);

	assert.equal(channel.edits.length, 0, "额度用尽后不应有成功编辑");
	assert.ok(
		channel.texts().some((t) => /✅ 完成/.test(t)),
		"最终总结应通过新消息送达",
	);
	assert.ok(channel.markdowns().some((m) => m.includes("这是答案正文")), "答案仍应单独发回");
});

test("任务排队：第二条先收到排队提示", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			await tick(80);
			return result("ok");
		},
	});

	channel.emit("message", message("第一个任务"));
	await tick(10);
	channel.emit("message", message("第二个任务"));
	await tick(250);

	assert.deepEqual(pi.runs, ["第一个任务", "第二个任务"]);
	assert.ok(
		channel.texts().some((t) => /排队/.test(t)),
		"第二条应提示排队",
	);
});

test("/help 与 /status 走命令分支，不进 Agent", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", message("/help"));
	await tick();
	channel.emit("message", message("/status"));
	await tick();

	assert.equal(pi.runs.length, 0);
	const all = [...channel.markdowns(), ...channel.texts()].join("\n");
	assert.match(all, /Agent 状态/);
	assert.match(all, /homelab\/test-model/);
	assert.match(all, /用法|直接发消息/);
});

test("/reset 与 /stop", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", message("/reset"));
	await tick();
	assert.equal(pi.resets, 1);

	channel.emit("message", message("/stop"));
	await tick();
	assert.match(channel.texts().join("\n"), /没有在跑/);
});

test("确认卡片：owner 点允许 → 回传 confirmed=true 并更新卡片", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			pi.emit("ui_request", {
				id: "ui1",
				method: "confirm",
				title: "危险命令确认",
				message: "rm -rf /tmp/x",
				timeout: 300000,
			});
			await tick(20);
			return result("done");
		},
	});

	channel.emit("message", message("删掉临时目录"));
	await tick(80);

	const card = channel.cards()[0];
	assert.ok(card, "应发出确认卡片");
	const action = card.elements.find((el: any) => el.tag === "action");
	const allow = action.actions.find((b: any) => b.value.v === true);
	assert.ok(allow, "应有允许按钮");

	channel.emit("cardAction", {
		messageId: "card-1",
		operator: { openId: OWNER },
		action: { value: allow.value },
	});
	await tick();

	assert.ok(pi.responses.some((r) => r.id === "ui1" && r.confirmed === true), "应回传 confirmed=true");
	assert.ok(channel.updatedCards.length > 0, "卡片应被更新成已处理");
});

test("确认卡片必须平铺到会话主列表（reply 进话题等于用户看不到）", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			pi.emit("ui_request", {
				id: "ui_t",
				method: "confirm",
				title: "危险命令确认",
				message: "rm -rf /tmp/x",
				timeout: 300000,
			});
			await tick(20);
			return result("done");
		},
	});

	channel.emit("message", message("删掉临时目录"));
	await tick(80);

	const envelope = channel.cardEnvelopes()[0];
	assert.ok(envelope, "应发出确认卡片");
	// 带 replyTo/replyInThread 会走 message.reply，卡片落在话题里，主列表看不见
	assert.equal(envelope.opts, undefined, "卡片必须走 message.create 平铺，不能 reply 进话题");
});

test("话题里的对话：回执和卡片都留在话题内，不跳到主会话", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			pi.emit("ui_request", { id: "ui_th", method: "confirm", title: "确认", message: "sudo -n true", timeout: 300000 });
			await tick(20);
			return result("done");
		},
	});

	channel.emit("message", { ...message("执行 sudo"), threadId: "omt_1", rootId: "om_root" });
	await tick(80);

	assert.equal(channel.sent[0]?.opts?.replyTo, "om_1", "回执要回到话题里");
	const envelope = channel.cardEnvelopes()[0];
	assert.ok(envelope, "应发出确认卡片");
	assert.equal(envelope.opts?.replyTo, "om_1", "卡片也得留在话题里，不能跑主会话去");
	assert.equal(envelope.opts?.replyInThread, true);
});

test("主会话里的对话：回执和卡片都平铺，不凭空建话题", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			pi.emit("ui_request", { id: "ui_m", method: "confirm", title: "确认", message: "sudo -n true", timeout: 300000 });
			await tick(20);
			return result("done");
		},
	});

	channel.emit("message", message("执行 sudo"));
	await tick(80);

	assert.equal(channel.sent[0]?.opts, undefined, "主会话的回执不该 reply 成话题");
	assert.equal(channel.cardEnvelopes()[0]?.opts, undefined, "主会话的卡片应平铺");
});

test("任务收尾后进度循环必须停下（否则回执永远停在「⏳ 处理中」）", async () => {
	const channel = new FakeChannel();
	channel.editDelayMs = 100; // 编辑慢，保证收尾时有一次编辑还在飞
	const pi = new FakePi();
	pi.nextRun = async (_m, handlers) => {
		handlers.onToolStart?.({ toolName: "bash", summary: "sleep 1", at: Date.now() });
		await tick(35);
		return result("ok");
	};
	const bridge = new Bridge(OWNER_CFG, pi, channel, { progressIntervalMs: 30 });
	await bridge.start();

	channel.emit("message", message("跑个长任务"));
	await tick(300); // 等收尾、finish 落地

	const settled = channel.edits.length;
	assert.match(channel.edits.at(-1)?.text ?? "", /✅ 完成/, "收尾后最后一条编辑应是完成回执");

	await tick(400); // 再等十几个周期
	assert.equal(channel.edits.length, settled, "收尾后不该再有任何进度编辑");
	assert.match(channel.edits.at(-1)?.text ?? "", /✅ 完成/, "回执不能被旧的「处理中」盖回去");
});

test("卡片点击来自非白名单 → 忽略", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			pi.emit("ui_request", { id: "ui2", method: "confirm", title: "确认", message: "x" });
			await tick(10);
			return result("done");
		},
	});
	channel.emit("message", message("干活"));
	await tick(60);

	channel.emit("cardAction", {
		messageId: "card-2",
		operator: { openId: "ou_stranger" },
		action: { value: { k: "ui", id: "ui2", v: true } },
	});
	await tick();
	assert.equal(pi.responses.length, 0);
});

test("选择题可以用文字回数字", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			pi.emit("ui_request", { id: "ui3", method: "select", title: "用哪个模型", options: ["flash", "pro"] });
			await tick(10);
			return result("done");
		},
	});
	channel.emit("message", message("挑一个"));
	await tick(60);

	channel.emit("message", message("2"));
	await tick();

	const response = pi.responses.find((r) => r.id === "ui3");
	assert.equal(response?.value, "pro");
});

test("输入类请求用下一条文字回答", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			pi.emit("ui_request", { id: "ui4", method: "input", title: "输入提交信息" });
			await tick(10);
			return result("done");
		},
	});
	channel.emit("message", message("提交代码"));
	await tick(60);

	channel.emit("message", message("fix: 修个 bug"));
	await tick();

	const response = pi.responses.find((r) => r.id === "ui4");
	assert.equal(response?.value, "fix: 修个 bug");
	assert.equal(pi.runs.length, 1, "输入的文字不该被当成新任务");
});

test("pi 进程挂了会通知当前对话", async () => {
	const { channel, pi } = await mount({
		nextRun: async () => {
			await tick(50);
			return result("done");
		},
	});
	channel.emit("message", message("跑个长任务"));
	await tick(10);
	pi.emit("down", { wasActive: true });
	await tick(80);
	assert.ok(channel.texts().some((t) => /异常退出/.test(t)));
});

test("群里主会话没 @：不执行也不回任何消息（只在 debug 日志里留一笔）", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", { ...message("随口一句"), chatType: "group" });
	await tick(60);
	assert.equal(pi.runs.length, 0, "群里没 @ 不该开工");
	assert.equal(channel.sent.length, 0, "也不该回嘴");
});

test("群里主会话 @ 了机器人：正常处理", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", { ...message("看下磁盘"), chatType: "group", mentionedBot: true });
	await tick(60);
	assert.deepEqual(pi.runs, ["看下磁盘"]);
	assert.equal(channel.sent[0]?.opts, undefined, "主会话里平铺回来");
});

test("群里话题内不 @ 也处理，回复仍留在话题里", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", {
		...message("df -h 这个怎么看"),
		messageId: "om_t",
		chatType: "group",
		threadId: "omt_1",
		rootId: "om_root",
	});
	await tick(60);

	assert.deepEqual(pi.runs, ["df -h 这个怎么看"]);
	assert.equal(channel.sent[0]?.opts?.replyTo, "om_t", "回执要回到话题里");
	assert.equal(channel.sent[0]?.opts?.replyInThread, true);
});

test("话题里 @所有人（mentionAll）不处理", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", { ...message("通知一下"), chatType: "group", threadId: "omt_1", mentionAll: true });
	await tick(60);
	assert.equal(pi.runs.length, 0, "话题里的 @所有人 不该当任务");
});

test("引用回复：被引用的那条正文会拼进 prompt", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", {
		...message("这条怎么处理"),
		chatType: "group",
		mentionedBot: true,
		replyToMessageId: "om_parent",
	});
	await tick(60);

	assert.deepEqual(channel.quoteCalls, ["om_parent"]);
	assert.deepEqual(pi.runs, ["[引用 · 其他成员]\n磁盘告警：/ 用到 92%\n\n---\n这条怎么处理"]);
});

test("引用自己/机器人的消息：引用块只标身份", async () => {
	const { channel, pi } = await mount();
	channel.quoted = { ...channel.quoted, sender: { id: "ou_owner", sender_type: "user" } };
	channel.emit("message", { ...message("继续"), replyToMessageId: "om_parent" });
	await tick(60);
	assert.equal(pi.runs[0], "[引用 · 你]\n磁盘告警：/ 用到 92%\n\n---\n继续");

	channel.quoted = { ...channel.quoted, sender: { id: "ou_bot", sender_type: "app" } };
	channel.emit("message", { ...message("再来一次"), messageId: "om_2", replyToMessageId: "om_parent2" });
	await tick(80);
	assert.equal(pi.runs[1], "[引用 · 机器人]\n磁盘告警：/ 用到 92%\n\n---\n再来一次");
});

test("引用回复：拉不到被引用消息（没权限）就按原文处理", async () => {
	const { channel, pi } = await mount();
	channel.quoteError = { response: { data: { code: 230027, msg: "need scope: im:message.group_msg" } } };
	channel.emit("message", { ...message("这条怎么处理"), replyToMessageId: "om_parent" });
	await tick(60);

	assert.deepEqual(pi.runs, ["这条怎么处理"], "不该因为引用拉不到就丢任务");
	assert.ok(channel.texts().some((t) => /收到/.test(t)), "回执照常");
});

test("引用 + 命令：走命令分支，不去拉引用", async () => {
	const { channel, pi } = await mount();
	channel.emit("message", { ...message("/status"), replyToMessageId: "om_parent" });
	await tick(60);

	assert.equal(pi.runs.length, 0);
	assert.deepEqual(channel.quoteCalls, [], "命令不需要引用正文");
	assert.match(channel.markdowns().join("\n"), /Agent 状态/);
});

test("首次配置模式：白名单为空时只回 open_id，不执行任务", async () => {
	const cfg = {
		...OWNER_CFG,
		probeMode: true,
		feishu: { ...OWNER_CFG.feishu, ownerOpenIds: [] },
	} as unknown as Config;
	const channel = new FakeChannel();
	const pi = new FakePi();
	const bridge = new Bridge(cfg, pi, channel);
	await bridge.start();

	channel.emit("message", message("帮我删库", "ou_newbie"));
	await tick();

	assert.equal(pi.runs.length, 0, "探测模式绝不执行任务");
	const reply = channel.texts().join("\n");
	assert.match(reply, /ou_newbie/, "应把 open_id 回给发送者");
	assert.match(reply, /OWNER_OPEN_IDS/);
});
