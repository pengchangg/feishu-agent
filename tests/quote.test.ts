import assert from "node:assert/strict";
import { test } from "node:test";
import { setLogLevel } from "../src/log.ts";
import { messageToText, QuoteFetcher, quoteHeading, type FetchedMessage } from "../src/quote.ts";

setLogLevel("error");

const CTX = { ownerOpenIds: ["ou_owner"], botIds: ["ou_bot", "cli_x"] };

function fetched(overrides: Partial<FetchedMessage> = {}): FetchedMessage {
	return {
		message_id: "om_parent",
		msg_type: "text",
		body: { content: JSON.stringify({ text: "磁盘快满了" }) },
		sender: { id: "ou_owner", id_type: "open_id", sender_type: "user" },
		...overrides,
	};
}

const BOT: FetchedMessage = { ...fetched(), sender: { id: "ou_bot", id_type: "open_id", sender_type: "app" } };

test("messageToText：文本消息、@ 占位符清掉", () => {
	assert.equal(messageToText(fetched()), "磁盘快满了");
	assert.equal(
		messageToText(fetched({ body: { content: JSON.stringify({ text: "@_user_1 看下磁盘" }) } })),
		"看下磁盘",
	);
});

test("messageToText：富文本（post）拼成纯文本，含链接与 @", () => {
	const body = {
		content: JSON.stringify({
			title: "告警",
			content: [
				[
					{ tag: "text", text: "磁盘 " },
					{ tag: "a", text: "详情", href: "https://example.com" },
				],
				[{ tag: "at", user_name: "老王" }, { tag: "img" }],
			],
		}),
	};
	assert.equal(
		messageToText(fetched({ msg_type: "post", body })),
		"告警\n磁盘 详情(https://example.com)\n@老王[图片]",
	);

	// 事件里带语言壳的 post 也要认
	const wrapped = {
		content: JSON.stringify({ zh_cn: { title: "", content: [[{ tag: "text", text: "就这一句" }]] } }),
	};
	assert.equal(messageToText(fetched({ msg_type: "post", body: wrapped })), "就这一句");
});

test("messageToText：非文本消息用占位符，不认识/坏 JSON 也不会炸", () => {
	assert.equal(messageToText(fetched({ msg_type: "image", body: { content: '{"image_key":"k"}' } })), "[图片]");
	assert.equal(messageToText(fetched({ msg_type: "file", body: { content: '{"file_name":"a.log"}' } })), "[文件 a.log]");
	assert.equal(messageToText(fetched({ msg_type: "interactive", body: { content: "{}" } })), "[卡片消息]");
	assert.equal(messageToText(fetched({ msg_type: "merge_forward", body: { content: "{}" } })), "[合并转发的聊天记录]");
	assert.equal(messageToText(fetched({ msg_type: "whatever", body: { content: "{}" } })), "[whatever]");
	assert.equal(messageToText(fetched({ msg_type: "text", body: { content: "{坏 json" } })), "[文本消息]");
	assert.equal(messageToText({}), "[未知消息]");
});

test("quoteHeading：只标身份，不解析昵称", () => {
	assert.equal(quoteHeading("ou_owner", CTX), "你");
	assert.equal(quoteHeading("ou_bot", CTX), "机器人");
	assert.equal(quoteHeading("cli_x", CTX), "机器人");
	assert.equal(quoteHeading("ou_someone", CTX), "其他成员");
	assert.equal(quoteHeading(undefined, CTX), "引用消息");
});

test("QuoteFetcher：取到就拼成 [引用 · 身份] 块，并按 messageId 缓存", async () => {
	let calls = 0;
	const fetcher = new QuoteFetcher({
		getMessage: async (id) => {
			calls += 1;
			return id === "om_bot" ? BOT : fetched();
		},
		context: () => CTX,
	});

	assert.equal(await fetcher.block("om_parent"), "[引用 · 你]\n磁盘快满了");
	assert.equal(await fetcher.block("om_bot"), "[引用 · 机器人]\n磁盘快满了");
	assert.equal(await fetcher.block("om_parent"), "[引用 · 你]\n磁盘快满了");
	assert.equal(calls, 2, "同一条只该拉一次");
});

test("QuoteFetcher：拿不到就静默降级（undefined），同类失败只 warn 一次", async () => {
	const original = process.stderr.write.bind(process.stderr);
	const lines: string[] = [];
	(process.stderr as any).write = (chunk: any) => {
		lines.push(String(chunk));
		return true;
	};
	setLogLevel("warn");
	try {
		let calls = 0;
		const fetcher = new QuoteFetcher({
			getMessage: async () => {
				calls += 1;
				throw { response: { data: { code: 230027, msg: "need scope: im:message.group_msg" } } };
			},
			context: () => CTX,
		});

		assert.equal(await fetcher.block("om_a"), undefined);
		assert.equal(await fetcher.block("om_b"), undefined);
		assert.equal(await fetcher.block("om_a"), undefined);
		assert.equal(calls, 2, "失败结果也缓存，同一条不该反复重试");
		assert.equal(lines.filter((l) => l.includes("[quote]")).length, 1, "同一类失败只 warn 一次");
	} finally {
		(process.stderr as any).write = original;
		setLogLevel("error");
	}
});

test("QuoteFetcher：没有 getMessage（假 channel / 没 rawClient）时直接跳过", async () => {
	const fetcher = new QuoteFetcher({ context: () => CTX });
	assert.equal(await fetcher.block("om_parent"), undefined);
	assert.equal(await fetcher.block(undefined), undefined);
});
