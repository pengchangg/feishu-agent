/** 飞书消息卡片（v1 schema）+ 文本切分工具。 */

export interface UiButton {
	label: string;
	value: Record<string, unknown>;
	type?: "primary" | "danger" | "default";
}

const BUTTON_LIMIT = 5;

function md(text: string): Record<string, unknown> {
	return { tag: "div", text: { tag: "lark_md", content: text } };
}

export function confirmCard(opts: {
	title: string;
	body: string;
	buttons: UiButton[];
	footer?: string;
	headerTemplate?: string;
}): Record<string, unknown> {
	const actions = opts.buttons.slice(0, BUTTON_LIMIT).map((button, index) => ({
		tag: "button",
		text: { tag: "plain_text", content: button.label },
		type: button.type ?? (index === 0 ? "primary" : "default"),
		value: button.value,
	}));
	const elements: Record<string, unknown>[] = [md(opts.body)];
	if (actions.length > 0) {
		elements.push({ tag: "hr" });
		elements.push({ tag: "action", actions });
	}
	if (opts.footer) {
		elements.push({ tag: "note", elements: [{ tag: "plain_text", content: opts.footer }] });
	}
	return {
		config: { wide_screen_mode: true, update_multi: true },
		header: {
			template: opts.headerTemplate ?? "orange",
			title: { tag: "plain_text", content: opts.title },
		},
		elements,
	};
}

export function decidedCard(opts: {
	title: string;
	body: string;
	decision: string;
	template: "green" | "red" | "grey";
}): Record<string, unknown> {
	return {
		config: { wide_screen_mode: true, update_multi: true },
		header: {
			template: opts.template,
			title: { tag: "plain_text", content: opts.title },
		},
		elements: [md(opts.body), { tag: "hr" }, md(`**结果**：${opts.decision}`)],
	};
}

/** 把长文本包成代码块（防止内容跑出格式化）。 */
export function codeBlock(text: string): string {
	const safe = text.replace(/```/g, "'''");
	return `\`\`\`\n${safe}\n\`\`\``;
}
