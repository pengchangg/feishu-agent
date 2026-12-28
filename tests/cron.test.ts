import assert from "node:assert/strict";
import { test } from "node:test";
import { nextRunAt, parseCron } from "../src/cron.ts";

test("parseCron：解析 * 与区间/步长，7 归一成周日", () => {
	const s = parseCron("*/15 9-17 * * 7");
	assert.deepEqual([...s.minute], [0, 15, 30, 45]);
	assert.deepEqual([...s.hour], [9, 10, 11, 12, 13, 14, 15, 16, 17]);
	assert.deepEqual([...s.dayOfWeek], [0]);
	assert.equal(s.domRestricted, false);
	assert.equal(s.dowRestricted, true);
});

test("parseCron：非法表达式报错", () => {
	assert.throws(() => parseCron("* * * *"), /5 个字段/);
	assert.throws(() => parseCron("60 * * * *"), /超出范围/);
	assert.throws(() => parseCron("* * * * */0"), /步长非法/);
	assert.throws(() => parseCron("* * * * 1-2-3"), /范围非法/);
});

test("nextRunAt：严格大于给定时间，按本地时区计算下一次", () => {
	const after = new Date(2026, 0, 5, 10, 0, 0).getTime(); // 周一 10:00
	const next = nextRunAt("30 9 * * 1-5", after);
	assert.equal(new Date(next!).getTime(), new Date(2026, 0, 6, 9, 30, 0).getTime());
	// 恰好在触发点上时，应返回下一次而不是同一时刻
	const exact = new Date(2026, 0, 6, 9, 30, 0).getTime();
	assert.equal(new Date(nextRunAt("30 9 * * 1-5", exact)!).getTime(), new Date(2026, 0, 7, 9, 30, 0).getTime());
});

test("nextRunAt：日与周都限制时按 cron 语义取 OR", () => {
	// 2026-01-01 是周四。表达式“每月 1 号或每周一 0 点”
	const after = new Date(2025, 11, 31, 12, 0, 0).getTime();
	const next = nextRunAt("0 0 1 * 1", after);
	// 先到 2026-01-01（周四，1 号）
	assert.equal(new Date(next!).getTime(), new Date(2026, 0, 1, 0, 0, 0).getTime());
});

test("nextRunAt：2 月 30 日永不触发返回 undefined", () => {
	const after = new Date(2026, 0, 1, 0, 0, 0).getTime();
	assert.equal(nextRunAt("0 0 30 2 *", after), undefined);
});
