import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	expandHome,
	fileSize,
	formatBytes,
	Inbox,
	MAX_ATTACHMENTS,
	mediaBlock,
	parseOutbound,
	planAttachment,
	safeFileName,
	stripMediaPlaceholders,
} from "../src/media.ts";

function tmpdir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("parseOutbound：抽出 MEDIA: 行并从正文删除", () => {
	const plan = parseOutbound("生成好了：\nMEDIA:/tmp/a.png\nMEDIA:/tmp/b.pdf\n以上。");
	assert.deepEqual(plan.paths, ["/tmp/a.png", "/tmp/b.pdf"]);
	assert.equal(plan.text, "生成好了：\n以上。");
	assert.equal(plan.dropped, 0);
});

test("parseOutbound：去重、展开 ~、去掉反引号/引号", () => {
	const plan = parseOutbound(['MEDIA:"/tmp/x.png"', "MEDIA: `/tmp/x.png`", "MEDIA:~/y.png", "MEDIA:/tmp/x.png"].join("\n"));
	const home = os.homedir();
	assert.deepEqual(plan.paths, ["/tmp/x.png", path.join(home, "y.png")]);
	assert.equal(plan.text, "");
});

test("parseOutbound：Markdown 本地图片兜底，远程链接保留", () => {
	const plan = parseOutbound("看图 ![截图](/tmp/shot.png) 还有 ![x](https://e.com/a.png)");
	assert.deepEqual(plan.paths, ["/tmp/shot.png"]);
	assert.match(plan.text, /看图/);
	assert.match(plan.text, /https:\/\/e\.com\/a\.png/, "远程图片不该被当成附件");
});

test("parseOutbound：超过上限的附件被丢掉并计数", () => {
	const text = Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, i) => `MEDIA:/tmp/f${i}.png`).join("\n");
	const plan = parseOutbound(text);
	assert.equal(plan.paths.length, MAX_ATTACHMENTS);
	assert.equal(plan.dropped, 2);
});

test("parseOutbound：普通文本原样保留", () => {
	const plan = parseOutbound("只是说一句话\n第二行");
	assert.deepEqual(plan.paths, []);
	assert.equal(plan.text, "只是说一句话\n第二行");
});

test("planAttachment：按扩展名分流，超限走错误", () => {
	assert.deepEqual(planAttachment("/tmp/a.PNG", 1024), { kind: "image" });
	assert.deepEqual(planAttachment("/tmp/a.webp", 1024), { kind: "image" });
	// 图片超过 10MB 时退回文件消息
	assert.deepEqual(planAttachment("/tmp/a.png", 11 * 1024 * 1024), { kind: "file" });
	assert.deepEqual(planAttachment("/tmp/a.zip", 1024), { kind: "file" });
	assert.equal("error" in planAttachment("/tmp/a.zip", 0), true);
	assert.equal("error" in planAttachment("/tmp/a.zip", 31 * 1024 * 1024), true);
});

test("formatBytes / fileSize / expandHome", () => {
	assert.equal(formatBytes(0), "0 B");
	assert.equal(formatBytes(512), "512 B");
	assert.equal(formatBytes(1536), "1.5 KB");
	assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
	assert.equal(fileSize("/definitely/not/here"), 0);
	assert.equal(expandHome("~"), os.homedir());
	assert.equal(expandHome("~/x.png"), path.join(os.homedir(), "x.png"));
	assert.equal(expandHome("/abs/x.png"), "/abs/x.png");
});

test("safeFileName：去路径、危险字符、保持扩展名", () => {
	assert.equal(safeFileName("../../etc/passwd"), "passwd");
	assert.equal(safeFileName("my report (1).pdf"), "my_report_(1).pdf");
	assert.equal(safeFileName('a<b>c:"d".txt'), "a_b_c_d_.txt");
	assert.equal(safeFileName(undefined, "image.png"), "image.png");
	assert.equal(safeFileName("   ", "file.bin"), "file.bin");
	const long = `${"x".repeat(120)}.png`;
	const short = safeFileName(long);
	assert.ok(short.length <= 80, `应截断：${short.length}`);
	assert.ok(short.endsWith(".png"));
});

test("stripMediaPlaceholders：清掉飞书 key 占位符，保留本地/远程链接", () => {
	const raw = "看下这个 ![image](img_v2_abc) 和 <file key=\"file_v2_x\" name=\"a.pdf\"/>";
	assert.equal(stripMediaPlaceholders(raw), "看下这个 和");
	assert.equal(stripMediaPlaceholders("![截图](/tmp/a.png)"), "![截图](/tmp/a.png)");
	assert.equal(stripMediaPlaceholders("![x](https://e.com/a.png)"), "![x](https://e.com/a.png)");
});

test("mediaBlock：有路径带大小，下载失败也给一行", () => {
	const block = mediaBlock([
		{ kind: "image", path: "/inbox/img.png", size: 2048 },
		{ kind: "file", path: "/inbox/a.pdf", size: 1024, name: "a.pdf" },
		{ kind: "image", error: "下载失败" },
	]);
	assert.match(block, /\[用户发来的图片\] \/inbox\/img\.png \(2\.0 KB\)/);
	assert.match(block, /\[用户发来的文件\] \/inbox\/a\.pdf \(1\.0 KB\)/);
	assert.match(block, /下载失败/);
});

test("Inbox.destFor：每个消息一个目录，序号 + 清洗后的文件名", () => {
	const dir = tmpdir("inbox-dest-");
	const inbox = new Inbox(dir);
	const dest = inbox.destFor("om_1", 2, { kind: "file", fileName: "报表 2024.pdf" });
	assert.equal(dest, path.join(dir, "om_1", "2_报表_2024.pdf"));
	assert.ok(fs.statSync(path.dirname(dest)).isDirectory());
	// 没有文件名时按类型给个占位名
	assert.match(inbox.destFor("om_1", 3, { kind: "image" }), /3_image\.png$/);
	assert.match(
		inbox.destFor("om_2", 1, { kind: "image", contentType: "image/jpeg" }),
		/1_image\.jpg$/,
	);
});

test("Inbox.prune：只删超过保留天数的目录", () => {
	const dir = tmpdir("inbox-prune-");
	const inbox = new Inbox(dir);
	const oldDir = path.join(dir, "om_old");
	const newDir = path.join(dir, "om_new");
	fs.mkdirSync(oldDir, { recursive: true });
	fs.mkdirSync(newDir, { recursive: true });
	fs.writeFileSync(path.join(oldDir, "1_a.png"), "x");
	const eightDaysAgo = Date.now() - 8 * 86_400_000;
	fs.utimesSync(oldDir, new Date(eightDaysAgo), new Date(eightDaysAgo));

	assert.equal(inbox.prune(7), 1);
	assert.equal(fs.existsSync(oldDir), false);
	assert.equal(fs.existsSync(newDir), true);
	assert.equal(inbox.prune(0), 0, "0 天等于不清理");
});
