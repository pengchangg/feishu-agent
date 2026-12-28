import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findSession, latestSession, listSessions } from "../src/sessions.ts";

function writeSession(file: string, opts: { id: string; cwd: string; userText?: string; name?: string }) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: opts.id, timestamp: "2026-01-01T00:00:00.000Z", cwd: opts.cwd }),
		JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: opts.userText ?? "任务" }] } }),
		JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "回复" }] } }),
	];
	if (opts.name) {
		lines.push(JSON.stringify({ type: "session_info", id: "s1", parentId: "m2", timestamp: "2026-01-01T00:00:03.000Z", name: opts.name }));
	}
	fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
}

test("listSessions：按 cwd 过滤、按 mtime 倒序，并读出名称与首条用户消息摘要", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-sess-"));
	writeSession(path.join(dir, "a", "one.jsonl"), { id: "aaa111", cwd: "/proj/a", userText: "帮我看看磁盘空间" });
	const second = path.join(dir, "b", "two.jsonl");
	writeSession(second, { id: "bbb222", cwd: "/proj/a", userText: "第二个任务", name: "修复 bug" });
	writeSession(path.join(dir, "c", "other.jsonl"), { id: "ccc333", cwd: "/proj/b", userText: "别的项目" });
	// 让第二个文件明显更新
	const future = new Date(Date.now() + 10_000);
	fs.utimesSync(second, future, future);

	const list = listSessions(dir, { cwd: "/proj/a" });
	assert.equal(list.length, 2);
	assert.equal(list[0]!.id, "bbb222");
	assert.equal(list[0]!.name, "修复 bug");
	assert.equal(list[0]!.snippet, "第二个任务");
	assert.equal(list[1]!.id, "aaa111");
	assert.equal(latestSession(dir, "/proj/a")?.id, "bbb222");
	assert.equal(listSessions(dir, { limit: 1 }).length, 1);
});

test("findSession：支持序号、id 前缀、完整路径", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-sess-"));
	const one = path.join(dir, "one.jsonl");
	writeSession(one, { id: "abc123", cwd: "/proj/a", userText: "一" });
	const two = path.join(dir, "two.jsonl");
	writeSession(two, { id: "abd456", cwd: "/proj/a", userText: "二" });
	const list = listSessions(dir, { cwd: "/proj/a" });
	const sorted = [...list].sort((a, b) => a.path.localeCompare(b.path));
	assert.equal(findSession(sorted, "1")?.id, "abc123");
	assert.equal(findSession(sorted, "2")?.id, "abd456");
	assert.equal(findSession(sorted, "abc")?.id, "abc123");
	assert.equal(findSession(sorted, one)?.id, "abc123");
	assert.equal(findSession(sorted, "zzz"), undefined);
});
