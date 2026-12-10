import assert from "node:assert/strict";
import { test } from "node:test";
import { codeBlock, confirmCard, decidedCard } from "../src/cards.ts";

test("确认卡片结构符合 v1 schema", () => {
	const card = confirmCard({
		title: "⚠️ 需要你确认",
		body: "rm -rf /tmp/x",
		buttons: [
			{ label: "✅ 允许", type: "primary", value: { k: "ui", id: "abc", v: true } },
			{ label: "⛔ 拒绝", type: "danger", value: { k: "ui", id: "abc", v: false } },
		],
		footer: "300 秒内不点按拒绝处理",
	});

	const header = card.header as any;
	assert.equal(header.template, "orange");
	assert.equal(header.title.tag, "plain_text");

	const elements = card.elements as any[];
	const action = elements.find((el) => el.tag === "action");
	assert.ok(action, "应有 action 块");
	assert.equal(action.actions.length, 2);
	for (const button of action.actions) {
		assert.equal(button.tag, "button");
		assert.equal(button.text.tag, "plain_text");
		assert.equal(typeof button.value.id, "string");
	}
	assert.equal(elements.at(-1).tag, "note");
});

test("按钮最多 5 个，且首个为主按钮", () => {
	const card = confirmCard({
		title: "选择",
		body: "选一个",
		buttons: Array.from({ length: 8 }, (_, i) => ({ label: `选项${i + 1}`, value: { k: "ui", id: "x", v: i } })),
	});
	const action = (card.elements as any[]).find((el) => el.tag === "action");
	assert.equal(action.actions.length, 5);
	assert.equal(action.actions[0].type, "primary");
	assert.equal(action.actions[1].type, "default");
});

test("结论卡片颜色可区分", () => {
	for (const template of ["green", "red", "grey"] as const) {
		const card = decidedCard({ title: "t", body: "b", decision: "已处理", template });
		assert.equal((card.header as any).template, template);
	}
});

test("codeBlock 转义内部围栏", () => {
	const wrapped = codeBlock("```\necho hi\n```");
	assert.ok(wrapped.startsWith("```\n"));
	assert.ok(wrapped.endsWith("\n```"));
	assert.equal(wrapped.match(/```/g)?.length, 2);
});
