import fs from "node:fs";
import path from "node:path";
import { errText, log } from "./log.js";

/** 运行期覆盖：不重启服务也能改的模型/思考强度/工作目录，以及当前会话文件。 */
export interface RuntimeState {
	model?: string;
	thinking?: string;
	cwd?: string;
	sessionFile?: string;
}

export class RuntimeStore {
	constructor(private readonly file: string) {}

	load(): RuntimeState {
		try {
			if (!fs.existsSync(this.file)) return {};
			const raw = fs.readFileSync(this.file, "utf8");
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
			const state: RuntimeState = {};
			for (const key of ["model", "thinking", "cwd", "sessionFile"] as const) {
				const value = (parsed as Record<string, unknown>)[key];
				if (typeof value === "string" && value.trim() !== "") state[key] = value;
			}
			return state;
		} catch (error) {
			log.warn(`[runtime] 读取 ${this.file} 失败，按空状态处理: ${errText(error)}`);
			return {};
		}
	}

	save(state: RuntimeState): void {
		if (!this.file) return;
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			const tmp = `${this.file}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
			fs.renameSync(tmp, this.file);
		} catch (error) {
			log.warn(`[runtime] 写入 ${this.file} 失败: ${errText(error)}`);
		}
	}

	update(patch: Partial<RuntimeState>): RuntimeState {
		const next = { ...this.load(), ...patch };
		for (const key of ["model", "thinking", "cwd", "sessionFile"] as const) {
			if (next[key] === undefined || next[key] === "") delete next[key];
		}
		this.save(next);
		return next;
	}
}
