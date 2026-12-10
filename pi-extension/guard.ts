/**
 * 危险操作确认扩展（给 feishu-agent 用）
 *
 * Pi 本身不会给每个工具调用弹确认。这个扩展把「危险」找出来，用 ctx.ui 提问；
 * 在 `pi --mode rpc` 下，这些提问会变成 extension_ui_request，由飞书桥接转成
 * 卡片（点按钮）或「回 允许/拒绝」，超时按拒绝处理。
 *
 * 环境变量：
 *   GUARD_TIMEOUT_SEC   确认超时（秒，0 = 不超时），默认 300
 *   GUARD_ALLOW_ROOTS   允许写文件的根目录（冒号分隔），默认 pi 的工作目录
 *
 * 自我约束：只用类型擦除能处理的语法，不 import 任何包，方便 pi 直接加载 .ts。
 */

type UiOptions = { timeout?: number };

interface UiContext {
	hasUI?: boolean;
	mode?: string;
	ui: {
		select(title: string, options: string[], opts?: UiOptions): Promise<string | undefined>;
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
}

interface ToolCallEvent {
	toolName: string;
	input: Record<string, unknown>;
	toolCallId?: string;
}

type BlockResult = { block: true; reason: string } | undefined;

interface ExtensionAPI {
	on(
		event: "tool_call",
		handler: (event: ToolCallEvent, ctx: UiContext) => Promise<BlockResult> | BlockResult,
	): void;
}

const ALLOW = "✅ 允许";
const ALLOW_KIND = "👍 本会话一直允许这一类";
const DENY = "⛔ 拒绝";

const TIMEOUT_MS = (() => {
	const seconds = Number(process.env.GUARD_TIMEOUT_SEC ?? "300");
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
})();

const ALLOW_ROOTS = (process.env.GUARD_ALLOW_ROOTS ?? process.cwd())
	.split(":")
	.map((p) => p.trim())
	.filter(Boolean);

interface Rule {
	name: string;
	label: string;
	test: (command: string) => boolean;
}

const RULES: Rule[] = [
	{ name: "rm-recursive", label: "递归/强制删除（rm -r / rm -f）", test: (c) => /\brm\b[^|;&\n]*\s-[a-zA-Z]*[rR]/.test(c) || /\brm\b[^|;&\n]*\s-[a-zA-Z]*f/.test(c) },
	{ name: "sudo", label: "提权执行（sudo / doas）", test: (c) => /\b(sudo|doas)\b/.test(c) },
	{ name: "power", label: "关机/重启", test: (c) => /\b(shutdown|reboot|poweroff|halt)\b/.test(c) },
	{ name: "service", label: "启停系统服务（systemctl / service）", test: (c) => /\b(systemctl|service)\s+\w+/.test(c) },
	{ name: "disk", label: "磁盘级操作（dd / mkfs / fdisk / parted / shred）", test: (c) => /\b(dd|mkfs(\.\w+)?|fdisk|parted|shred)\b/.test(c) },
	{ name: "chmod", label: "批量改权限/属主（chmod -R / chown -R / 777）", test: (c) => /\b(chmod|chown)\b[^|;&\n]*(-R\b|777)/.test(c) },
	{ name: "git-force", label: "强推/改历史（git push --force、reset --hard、filter-branch）", test: (c) => /\bgit\s+(push\b[^|;&\n]*(--force\b|-f\b)|reset\s+--hard|filter-branch)/.test(c) },
	{ name: "container", label: "容器删除/清理（podman|docker rm / rmi / prune）", test: (c) => /\b(podman|docker)\b\s+(rm\b|rmi\b|prune\b|volume\s+rm|system\s+prune)/.test(c) },
	{ name: "curl-pipe", label: "下载即执行（curl|wget ... | sh）", test: (c) => /\b(curl|wget)\b[^|;&\n]*\|\s*(sudo\s+)?(ba|z|fi|da)?sh\b/.test(c) },
	{ name: "publish", label: "发布到包仓库（npm/pnpm/yarn publish）", test: (c) => /\b(npm|pnpm|yarn)\s+publish\b/.test(c) },
	{ name: "sql-destructive", label: "破坏性 SQL（DROP / TRUNCATE）", test: (c) => /\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(c) },
	{ name: "system-path", label: "写系统路径（/etc、/usr、/boot 等）", test: (c) => />\s*\/(etc|usr|boot|bin|sbin|lib|var\/lib)\//.test(c) },
	{ name: "kill", label: "强杀进程（kill -9 / killall）", test: (c) => /\b(kill\s+-9|killall)\b/.test(c) },
];

const allowedKinds = new Set<string>();

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function isInsideAllowedRoot(target: string): boolean {
	const resolved = target.startsWith("/") ? target : `${process.cwd()}/${target}`;
	const normalized = normalizePath(resolved);
	return ALLOW_ROOTS.some((root) => normalized === normalizePath(root) || normalized.startsWith(`${normalizePath(root)}/`));
}

/** 不依赖 node:path 的简单规范化（扩展里避免 import，减少加载风险）。 */
function normalizePath(input: string): string {
	const parts: string[] = [];
	for (const segment of input.split("/")) {
		if (!segment || segment === ".") continue;
		if (segment === "..") parts.pop();
		else parts.push(segment);
	}
	return `/${parts.join("/")}`;
}

export default function guard(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		// 没有 UI 就是没法确认，危险动作一律拦掉（fail-safe）
		const canAsk = ctx.hasUI !== false && !!ctx.ui;

		if (event.toolName === "bash") {
			const command = String(event.input.command ?? "");
			const hits = RULES.filter((rule) => !allowedKinds.has(rule.name) && rule.test(command));
			if (hits.length === 0) return undefined;

			if (!canAsk) {
				return { block: true, reason: `需要人工确认但当前没有 UI：${hits.map((h) => h.label).join("、")}` };
			}

			const choice = await ctx.ui.select(
				`⚠️ 危险命令确认\n\n风险：${hits.map((h) => h.label).join("、")}\n\n要执行的命令：\n${clip(command, 600)}`,
				[ALLOW, ALLOW_KIND, DENY],
				TIMEOUT_MS ? { timeout: TIMEOUT_MS } : undefined,
			);

			if (choice === ALLOW) return undefined;
			if (choice === ALLOW_KIND) {
				for (const hit of hits) allowedKinds.add(hit.name);
				ctx.ui.notify(`本会话已放行：${hits.map((h) => h.label).join("、")}`, "warning");
				return undefined;
			}
			return {
				block: true,
				reason: choice === DENY ? "用户拒绝执行这条命令" : "确认超时/未确认，按拒绝处理",
			};
		}

		if (event.toolName === "write" || event.toolName === "edit") {
			const target = String(event.input.path ?? "");
			if (!target || isInsideAllowedRoot(target)) return undefined;
			if (!canAsk) {
				return { block: true, reason: `写入 ${target} 在允许目录之外，且当前没有 UI 可以确认` };
			}
			const choice = await ctx.ui.select(
				`⚠️ 目录外写入确认\n\n要写：${clip(target, 300)}\n允许目录：${ALLOW_ROOTS.join("、")}`,
				[ALLOW, DENY],
				TIMEOUT_MS ? { timeout: TIMEOUT_MS } : undefined,
			);
			return choice === ALLOW ? undefined : { block: true, reason: "用户拒绝在允许目录之外写文件" };
		}

		return undefined;
	});
}
