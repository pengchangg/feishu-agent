import fs from "node:fs";
import { config } from "./config.js";
import { Bridge } from "./bridge.js";
import { errText, log, setLogLevel } from "./log.js";
import { PiRpc } from "./pi.js";
import { RuntimeStore } from "./runtime.js";

setLogLevel(config.logLevel);

fs.mkdirSync(config.pi.sessionDir, { recursive: true });
if (!fs.existsSync(config.pi.cwd)) {
	log.error(`[agent] PI_CWD 不存在：${config.pi.cwd}`);
	process.exit(1);
}
if (!fs.existsSync(config.pi.guardExtension)) {
	log.warn(`[agent] 找不到确认扩展 ${config.pi.guardExtension}，危险命令将无人把关`);
}

const runtime = new RuntimeStore(config.pi.stateFile);
const pi = new PiRpc(config, runtime);
const bridge = new Bridge(config, pi, undefined, { runtime });
let shuttingDown = false;

async function shutdown(reason: string): Promise<void> {
	if (shuttingDown) {
		log.warn(`[main] 再次收到 ${reason}，强制退出`);
		process.exit(1);
	}
	shuttingDown = true;
	log.info(`[main] 收到 ${reason}，开始收尾`);
	try {
		await bridge.stop();
	} catch (error) {
		log.warn(`[main] 断开飞书失败: ${errText(error)}`);
	}
	try {
		await pi.stop();
	} catch (error) {
		log.warn(`[main] 停止 pi 失败: ${errText(error)}`);
	}
	log.info("[main] 已退出");
	process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
	log.error(`[main] 未处理的 Promise 拒绝: ${errText(reason)}`);
});
process.on("uncaughtException", (error) => {
	log.error(`[main] 未捕获异常: ${errText(error)}`);
	void shutdown("uncaughtException");
});

log.info("[main] 启动 feishu-agent");

try {
	await pi.start();
	await bridge.start();
} catch (error) {
	log.error(`[main] 启动失败: ${errText(error)}`);
	try {
		await bridge.stop();
	} catch {
		/* ignore */
	}
	try {
		await pi.stop();
	} catch {
		/* ignore */
	}
	process.exit(1);
}
