import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createTranscriber } from "../src/asr.ts";
import { setLogLevel } from "../src/log.ts";

setLogLevel("error");

const BASE = { model: "whisper-1", timeoutSec: 5, ffmpegBin: "ffmpeg" };

function tmpAudio(ext: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-asr-test-"));
	const file = path.join(dir, `voice${ext}`);
	fs.writeFileSync(file, "fake-audio");
	return file;
}

test("createTranscriber：CMD/URL 都未配置时返回 undefined", () => {
	assert.equal(createTranscriber(BASE), undefined);
	assert.equal(createTranscriber({ ...BASE, cmd: "   ", url: "  " }), undefined);
});

test("本地命令：非 wav 先转码，模板里的 {input} 被替换并加引号", async () => {
	const file = tmpAudio(".ogg");
	const commands: string[] = [];
	let ffmpegCalls = 0;
	const transcriber = createTranscriber(
		{ ...BASE, cmd: "whisper --file {input} --lang zh" },
		{
			runFfmpeg: async (_input, output) => {
				ffmpegCalls += 1;
				fs.writeFileSync(output, "wav");
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			},
			runShell: async (command) => {
				commands.push(command);
				return { code: 0, stdout: "你好世界\n", stderr: "", timedOut: false };
			},
		},
	);
	assert.ok(transcriber);
	assert.equal(await transcriber!.transcribe(file), "你好世界");
	assert.equal(ffmpegCalls, 1);
	assert.match(commands[0]!, /whisper --file '.*input\.wav' --lang zh/);
});

test("本地命令：wav 不转码，未写 {input} 时自动把路径拼在末尾", async () => {
	const file = tmpAudio(".wav");
	let ffmpegCalls = 0;
	const commands: string[] = [];
	const transcriber = createTranscriber(
		{ ...BASE, cmd: "my-asr" },
		{
			runFfmpeg: async () => {
				ffmpegCalls += 1;
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			},
			runShell: async (command) => {
				commands.push(command);
				return { code: 0, stdout: "ok", stderr: "", timedOut: false };
			},
		},
	);
	await transcriber!.transcribe(file);
	assert.equal(ffmpegCalls, 0);
	assert.equal(commands[0], `my-asr '${file}'`);
});

test("本地命令失败时回退 HTTP，并把文件与参数发到 /audio/transcriptions", async () => {
	const file = tmpAudio(".ogg");
	let captured: { url: string; headers: any; form: FormData } | undefined;
	const transcriber = createTranscriber(
		{ ...BASE, cmd: "broken", url: "https://asr.example/v1/audio/transcriptions", apiKey: "k", lang: "zh" },
		{
			runFfmpeg: async (_i, output) => {
				fs.writeFileSync(output, "wav");
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			},
			runShell: async () => ({ code: 1, stdout: "", stderr: "boom", timedOut: false }),
			fetchImpl: async (url, init) => {
				captured = { url: String(url), headers: init?.headers, form: init?.body as FormData };
				return new Response(JSON.stringify({ text: "转写结果" }), { status: 200 });
			},
		},
	);
	assert.equal(await transcriber!.transcribe(file), "转写结果");
	assert.ok(captured);
	assert.equal(captured!.url, "https://asr.example/v1/audio/transcriptions");
	assert.equal(captured!.headers.Authorization, "Bearer k");
	assert.equal(captured!.form.get("model"), "whisper-1");
	assert.equal(captured!.form.get("language"), "zh");
});

test("本地命令超时或 HTTP 报错时抛出明确错误", async () => {
	const file = tmpAudio(".wav");
	const timeout = createTranscriber(
		{ ...BASE, cmd: "slow" },
		{ runShell: async () => ({ code: null, stdout: "", stderr: "", timedOut: true }) },
	);
	await assert.rejects(() => timeout!.transcribe(file), /超时/);

	const http = createTranscriber(
		{ ...BASE, url: "https://asr.example/audio/transcriptions" },
		{ fetchImpl: async () => new Response("bad", { status: 500 }) },
	);
	await assert.rejects(() => http!.transcribe(file), /返回 500/);
});
