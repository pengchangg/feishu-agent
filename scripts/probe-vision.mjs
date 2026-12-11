#!/usr/bin/env node
/**
 * 探测哪些聊天模型真的能「看图」。
 *
 * 做法：现场生成一张 480×240 的 PNG（白底 + 黑色数字 + 右上角色块），
 * 用 OpenAI 兼容的 /chat/completions 以 data URL 发过去，问数字和颜色。
 * 回答里同时出现数字和颜色才算 pass。
 *
 * 只读：不写文件、不改配置；凭据从 ~/.pi/agent 读，输出里不回显。
 *
 *   node scripts/probe-vision.mjs                 # 全部候选
 *   node scripts/probe-vision.mjs --only deepseek-flash,glm-5.3
 *   node scripts/probe-vision.mjs --digits 7395 --color blue
 *   node scripts/probe-vision.mjs --json
 *   node scripts/probe-vision.mjs --png /tmp/probe.png
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

const AGENT_DIR = path.join(homedir(), ".pi", "agent");
const TIMEOUT_MS = 45_000;
const QUESTION = (digits) =>
	`只回答两件事：图里的 ${digits.length} 位数字是什么？右上角方块是什么颜色？格式：数字,颜色`;

const COLORS = {
	red: { rgb: [0xe1, 0x11, 0x22], match: /红|red/i, label: "红" },
	blue: { rgb: [0x11, 0x22, 0xe1], match: /蓝|blue/i, label: "蓝" },
	green: { rgb: [0x11, 0xa1, 0x22], match: /绿|green/i, label: "绿" },
};

// ---------------------------------------------------------------- PNG 生成

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([len, body, crc]);
}

// 5×7 点阵，够画 4821
const FONT = {
	"0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
	"1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
	"2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
	"3": ["01110", "10001", "00001", "00110", "00001", "10001", "01110"],
	"4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
	"5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
	"6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
	"7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
	"8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
	"9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

function makeTestPng(digits, colorName) {
	const color = COLORS[colorName];
	const W = 480;
	const H = 240;
	const px = Buffer.alloc(W * H * 3, 0xff); // 白底
	const set = (x, y, [r, g, b]) => {
		if (x < 0 || y < 0 || x >= W || y >= H) return;
		const i = (y * W + x) * 3;
		px[i] = r;
		px[i + 1] = g;
		px[i + 2] = b;
	};

	// 右上角 64×64 纯色方块
	const sq = { x: W - 64 - 16, y: 16, size: 64 };
	for (let y = sq.y; y < sq.y + sq.size; y++) {
		for (let x = sq.x; x < sq.x + sq.size; x++) set(x, y, color.rgb);
	}

	// 黑色数字，放大 12 倍
	const scale = 12;
	const gap = 12;
	let cursor = 40;
	let darkPoints = 0;
	for (const digit of digits) {
		const glyph = FONT[digit];
		if (!glyph) throw new Error(`内置点阵没有数字 ${digit}`);
		for (let row = 0; row < glyph.length; row++) {
			for (let col = 0; col < glyph[row].length; col++) {
				if (glyph[row][col] !== "1") continue;
				darkPoints++;
				for (let dy = 0; dy < scale; dy++) {
					for (let dx = 0; dx < scale; dx++) {
						set(cursor + col * scale + dx, 100 + row * scale + dy, [0x11, 0x11, 0x11]);
					}
				}
			}
		}
		cursor += 5 * scale + gap;
	}

	// 每行前加 filter byte 0
	const raw = Buffer.alloc(H * (1 + W * 3));
	for (let y = 0; y < H; y++) {
		raw[y * (1 + W * 3)] = 0;
		px.copy(raw, y * (1 + W * 3) + 1, y * W * 3, (y + 1) * W * 3);
	}

	// 自检：方块 64×64，数字点数 × 12²
	let square = 0;
	let dark = 0;
	for (let i = 0; i < px.length; i += 3) {
		if (px[i] === color.rgb[0] && px[i + 1] === color.rgb[1]) square++;
		else if (px[i] === 0x11 && px[i + 1] === 0x11) dark++;
	}
	if (square !== 64 * 64 || dark !== darkPoints * 12 * 12) {
		throw new Error(`测试图自检失败：square=${square} dark=${dark}（期望 ${darkPoints * 144}）`);
	}

	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(W, 0);
	ihdr.writeUInt32BE(H, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // truecolor RGB
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

// ---------------------------------------------------------------- 读配置

function readJson(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`读不了 ${file}：${error.message}`);
	}
}

function candidates() {
	const models = readJson(path.join(AGENT_DIR, "models.json"));
	const store = readJson(path.join(AGENT_DIR, "models-store.json"));
	const auth = readJson(path.join(AGENT_DIR, "auth.json"));
	const list = [];

	for (const [providerId, provider] of Object.entries(models.providers ?? {})) {
		for (const model of provider.models ?? []) {
			list.push({
				id: `${providerId}/${model.id}`,
				baseUrl: provider.baseUrl,
				apiKey: provider.apiKey,
			});
		}
	}

	const storeProviders = store.providers ?? store;
	for (const [providerId, provider] of Object.entries(storeProviders)) {
		const apiKey = auth[providerId]?.key;
		for (const model of provider.models ?? []) {
			const baseUrl = model.baseUrl ?? provider.baseUrl;
			if (!baseUrl || !apiKey) continue;
			list.push({ id: `${providerId}/${model.id}`, baseUrl, apiKey });
		}
	}

	const seen = new Set();
	return list.filter((c) => {
		if (seen.has(c.id)) return false;
		seen.add(c.id);
		return true;
	});
}

// ---------------------------------------------------------------- 调用

async function post(url, apiKey, model, dataUrl, question) {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({
			model,
			temperature: 0,
			max_tokens: 512,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: question },
						{ type: "image_url", image_url: { url: dataUrl } },
					],
				},
			],
		}),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	const text = await response.text();
	return { status: response.status, text };
}

function textOf(content) {
	if (typeof content === "string") return content.trim();
	if (Array.isArray(content)) {
		return content
			.map((part) => (typeof part?.text === "string" ? part.text : ""))
			.join("")
			.trim();
	}
	return "";
}

function answerOf(body) {
	try {
		const parsed = JSON.parse(body);
		const message = parsed?.choices?.[0]?.message;
		const content = textOf(message?.content);
		const reasoning = textOf(message?.reasoning_content ?? message?.reasoning);
		return { content, reasoning };
	} catch {
		return { content: "", reasoning: "" };
	}
}

function errorText(body) {
	try {
		const parsed = JSON.parse(body);
		const message = parsed?.error?.message ?? parsed?.message ?? parsed?.msg;
		return typeof message === "string" ? message.slice(0, 120) : "";
	} catch {
		return String(body ?? "").replace(/\s+/g, " ").slice(0, 120);
	}
}

function urlsFor(baseUrl) {
	const base = baseUrl.replace(/\/+$/, "");
	const list = [`${base}/chat/completions`];
	if (!base.endsWith("/v1")) list.push(`${base}/v1/chat/completions`);
	return list;
}

async function ask(candidate, dataUrl, digits, colorName) {
	const started = Date.now();
	let lastError = "";
	for (const url of urlsFor(candidate.baseUrl)) {
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const { status, text } = await post(
					url,
					candidate.apiKey,
					candidate.id.split("/").pop(),
					dataUrl,
					QUESTION(digits),
				);
				const ms = Date.now() - started;
				if (status === 404 && attempt === 0) break; // 换下一个 URL 形态
				if (status === 429 || status >= 500) {
					lastError = `HTTP ${status} ${errorText(text)}`;
					continue;
				}
				if (status !== 200) {
					return { verdict: "error", ms, answer: `HTTP ${status} ${errorText(text)}` };
				}
				const { content, reasoning } = answerOf(text);
				const looksRight = (value) =>
					new RegExp(digits).test(value) && COLORS[colorName].match.test(value);
				const where = looksRight(content) ? "content" : looksRight(reasoning) ? "reasoning" : "";
				return {
					verdict: where ? "pass" : "fail",
					ms,
					source: where,
					answer: content || (reasoning ? `[thinking] ${reasoning}` : "(空回答)"),
				};
			} catch (error) {
				lastError = error?.name === "TimeoutError" ? `超时 ${TIMEOUT_MS}ms` : String(error?.message ?? error);
			}
		}
	}
	return { verdict: "error", ms: Date.now() - started, answer: lastError || "请求失败" };
}

async function main() {
	const args = process.argv.slice(2);
	const valueOf = (name) => {
		const index = args.indexOf(name);
		if (index < 0) return undefined;
		const value = args[index + 1];
		if (!value || value.startsWith("--")) {
			console.error(`${name} 后面要跟一个值`);
			process.exit(1);
		}
		return value;
	};
	const only = valueOf("--only")?.split(",").map((s) => s.trim()) ?? null;
	const json = args.includes("--json");

	const digits = valueOf("--digits") ?? "4821";
	const colorName = valueOf("--color") ?? "red";
	if (!/^[0-9]{2,6}$/.test(digits)) {
		console.error("--digits 需要 2~6 位数字");
		process.exit(1);
	}
	if (!COLORS[colorName]) {
		console.error(`--color 只支持：${Object.keys(COLORS).join(" / ")}`);
		process.exit(1);
	}

	const png = makeTestPng(digits, colorName);
	const dataUrl = `data:image/png;base64,${png.toString("base64")}`;

	const pngOut = valueOf("--png");
	if (pngOut) {
		writeFileSync(pngOut, png);
		console.log(`测试图已写到 ${pngOut}（480×240，数字 ${digits} + ${COLORS[colorName].label}方块）`);
	}

	let list = candidates();
	if (only) {
		list = list.filter((c) => only.some((needle) => c.id === needle || c.id.endsWith(`/${needle}`)));
		if (list.length === 0) {
			console.error(`没有匹配的候选：${only.join(", ")}`);
			process.exit(1);
		}
	}

	console.log(`测试图 ${png.length} bytes，候选 ${list.length} 个\n`);
	const results = [];
	for (const candidate of list) {
		process.stdout.write(`… ${candidate.id}\r`);
		const result = await ask(candidate, dataUrl, digits, colorName);
		results.push({ model: candidate.id, ...result, answer: result.answer.slice(0, 300) });
		const answer = result.answer.replace(/\s+/g, " ").slice(0, 60);
		console.log(`${result.verdict.padEnd(5)} ${String(result.ms).padStart(6)}ms  ${candidate.id.padEnd(32)} ${answer}`);
	}

	const passed = results.filter((r) => r.verdict === "pass");
	console.log(`\n汇总：${passed.length}/${results.length} pass`);
	for (const r of passed) console.log(`  ✅ ${r.model} (${r.ms}ms)`);
	const homelab = passed.filter((r) => r.model.startsWith("homelab/")).sort((a, b) => a.ms - b.ms);
	if (homelab.length > 0) console.log(`\n免费网关最快可用：${homelab[0].model} (${homelab[0].ms}ms)`);

	if (json) console.log(`\n${JSON.stringify(results, null, 2)}`);
}

await main();
