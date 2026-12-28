import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ScheduleRunner, ScheduleStore } from "../src/schedule.ts";
import { setLogLevel } from "../src/log.ts";

setLogLevel("error");

function tmpFile(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-sched-"));
	return path.join(dir, "schedules.json");
}

test("ScheduleStore：增删改查并落盘，重启后能恢复", () => {
	const file = tmpFile();
	const store = new ScheduleStore(file);
	const entry = store.add({
		cron: "0 9 * * *",
		prompt: "每天汇报磁盘",
		chatId: "oc_chat",
		anchor: { replyTo: "om_root", replyInThread: true },
	});
	assert.match(entry.id, /^[a-z0-9]{4}$/);
	assert.equal(store.list().length, 1);
	assert.equal(store.get(entry.id)?.anchor?.replyTo, "om_root");

	assert.equal(store.setEnabled(entry.id, false), true);
	assert.equal(store.get(entry.id)?.enabled, false);
	assert.equal(store.markRun(entry.id, 12345, "queued"), true);

	const reloaded = new ScheduleStore(file);
	const loaded = reloaded.get(entry.id);
	assert.ok(loaded);
	assert.equal(loaded!.enabled, false);
	assert.equal(loaded!.lastRunAt, 12345);
	assert.equal(loaded!.lastStatus, "queued");

	assert.equal(reloaded.remove(entry.id), true);
	assert.equal(reloaded.remove(entry.id), false);
	assert.equal(new ScheduleStore(file).list().length, 0);
});

test("ScheduleStore：非法 cron 拒绝添加，损坏文件按空列表处理", () => {
	const file = tmpFile();
	const store = new ScheduleStore(file);
	assert.throws(() => store.add({ cron: "bad", prompt: "x", chatId: "c" }), /5 个字段/);
	fs.writeFileSync(file, "{not json", "utf8");
	assert.deepEqual(new ScheduleStore(file).list(), []);
});

test("ScheduleRunner：到点触发、错过宽限记 missed、关闭的不触发", async () => {
	const file = tmpFile();
	const store = new ScheduleStore(file);
	const createdAt = new Date(2026, 0, 1, 10, 0, 0).getTime();
	const due = store.add({ cron: "* * * * *", prompt: "每分钟", chatId: "oc_chat" });
	store.markRun(due.id, createdAt, "queued");
	// 上面 markRun 会写 lastRunAt；重新设置为 createdAt 以固定基准
	const entries = store.list();
	assert.ok(entries.length === 1);
	// 直接改内存里的 lastRunAt 不落盘，靠 store 内部对象
	const raw = JSON.parse(fs.readFileSync(file, "utf8"));
	raw[0].lastRunAt = createdAt;
	raw[0].lastStatus = undefined;
	fs.writeFileSync(file, JSON.stringify(raw), "utf8");
	const store2 = new ScheduleStore(file);
	const off = store2.add({ cron: "* * * * *", prompt: "关闭的", chatId: "oc_chat" });
	store2.setEnabled(off.id, false);
	const queued: string[] = [];
	const runner = new ScheduleRunner({
		store: store2,
		enqueue: (entry) => queued.push(entry.id),
		graceMs: 5 * 60_000,
		now: () => new Date(2026, 0, 1, 10, 1, 0).getTime(),
	});
	await runner.tick();
	assert.deepEqual(queued, [due.id]);
	assert.equal(store2.get(due.id)?.lastStatus, "queued");

	const queued2: string[] = [];
	const missedRunner = new ScheduleRunner({
		store: store2,
		enqueue: (entry) => queued2.push(entry.id),
		graceMs: 5 * 60_000,
		now: () => new Date(2026, 0, 1, 10, 30, 0).getTime(),
	});
	await missedRunner.tick();
	assert.deepEqual(queued2, [], "超过宽限不该再触发");
	assert.equal(store2.get(due.id)?.lastStatus, "missed");
});
