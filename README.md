# feishu-agent

飞书（自建应用机器人）→ 本地 Pi 编码助手的桥接。给机器人发消息，就能让这台机器上的 `pi` 读文件、跑命令、改代码，结果回在飞书里。

- 传输：飞书**长连接（WebSocket）** —— 不用公网 IP、不用内网穿透。
- 执行：`pi --mode rpc` 子进程（JSONL 协议，见 `pi` 的 `docs/rpc.md`）。
- 安全：open_id 白名单 + 危险命令/目录外写入的**确认卡片**，超时按拒绝处理。

## 架构

```
飞书 App ──WS──> src/index.ts
                    ├── bridge.ts   消息路由 / 串行队列 / 进度回执 / 卡片交互
                    ├── poll.ts     补漏轮询（事件没送到时用 HTTP 拉消息列表兜底）
                    ├── pi.ts       pi --mode rpc 子进程（崩溃自动重启；可恢复历史会话）
                    ├── media.ts    图片/文件/语音收发（MEDIA: 解析 + 入站落盘 Inbox）
                    ├── sessions.ts 历史会话扫描/恢复（/sessions、/resume）
                    ├── runtime.ts  运行期模型/思考强度/工作目录覆盖（落盘 runtime.json）
                    ├── asr.ts      语音转写（本地命令或 OpenAI 兼容 HTTP）
                    ├── cron.ts     5 字段 cron 解析与下次触发时间
                    ├── schedule.ts 定时任务存储与调度器（/schedule）
                    └── cards.ts    交互卡片 + 文本切分
                            │
                            ├── prompts/media.md       "要发文件就写 MEDIA:/路径" 的系统提示
                            └── pi-extension/guard.ts  危险操作确认（ctx.ui → 飞书卡片）
```

一轮任务的数据流：飞书消息 → 白名单校验 →（图片/文件/语音下载到本地，语音按需转写）→ 回一条「⏳ 收到」→ `prompt` → 边跑边原地刷新进度（工具步骤 + 输出尾巴）→ `agent_settled` → 结果用 markdown 消息回复（超长自动切分，代码块不切断），结果里的 `MEDIA:/路径` 会变成真正的图片/文件消息。

> 完整架构图（部署视图与信任边界、模块依赖、一轮任务时序、进度回执状态机、确认卡片往返、pi 子进程生命周期）：[`docs/architecture.md`](docs/architecture.md)。
> 飞书应用要开哪些权限、订阅哪些事件、怎么自检： [`docs/permissions.md`](docs/permissions.md)。

### 为什么要补漏轮询

飞书的事件推送**不是 100% 可靠**。2026-12-10 实测：长连接全程没断、SDK 没丢（没有 stale/duplicate 日志）、journald 没抑制，但在私聊里连发 10 条，本机只收到 3 条 ws 帧 —— 有些 `im.message.receive_v1` 压根没被推过来，表现就是「聊天框没反应」。

所以桥接除了收事件，还会每 `FEISHU_POLL_MS`（默认 15s）用 `im.v1.message.list` 拉一次最近消息，把「创建时间在基线之后、但事件没送到」的用户消息补进来，走完全一样的处理流程。去重靠 message_id，事件送过的不会再跑一遍。日志里搜 `[poll] 补收到` 就能知道飞书丢了几条。

## 一、飞书后台配置

在 [开发者后台](https://open.feishu.cn/app) 打开你的自建应用：

1. **添加应用能力** → 开启「机器人」。
2. **权限管理**（最小可用集）：
   - `im:message:send_as_bot`（以应用身份发消息）
   - `im:message:update`（原地刷新进度、更新卡片）
   - `im:message:readonly`（引用回复时拉被引用的那条）
   - `im:message.p2p_msg:readonly`（私聊补漏轮询）
   - `im:message.group_msg`（想让**群**消息也走补漏轮询才要；不加只影响群补漏，正常对话/话题免 @/引用正文都不受影响）
   - `im:resource`（收图片/文件：下载用户发来的附件；不发媒体也建议留着，否则引用图片只能显示 `[图片]`）

   > 完整清单（含已授权但用不到的、事件订阅、实测状态、自检脚本）：[docs/permissions.md](docs/permissions.md)
3. **事件订阅** → 接收方式选「**使用长连接接收事件**」，然后添加：
   - `im.message.receive_v1`（接收消息）
   - `im.chat.member.bot.added_v1`（机器人被拉进群，可选）
4. **事件订阅 → 回调订阅**里加 `card.action.trigger`（卡片按钮点击）。
   > 平台若不允许把它配到长连接上，卡片按钮不会生效，但**文字回「允许」/「拒绝」仍然可用**（桥接两种都支持）。
5. **凭证与基础信息** 里抄下 `App ID` / `App Secret`。
6. **版本管理与发布** → 创建版本 → 申请发布（管理员审批）→ 用同租户账号把机器人加到单聊/群。

`open_id` 怎么拿：`OWNER_OPEN_IDS` 先留空启动，桥接会进「首次配置模式」——给它发一条消息，它会直接回你的 `open_id`（不执行任何任务）；把那个值填进 `.env` 的 `OWNER_OPEN_IDS` 再重启。

## 二、本机配置

```bash
cd ~/Development/feishu-agent
cp .env.example .env && chmod 600 .env
$EDITOR .env          # 填 FEISHU_APP_ID / FEISHU_APP_SECRET（OWNER_OPEN_IDS 可先空，见下面 open_id 用法）
npm install           # 已装过就跳过
npm run typecheck
npm start             # 前台跑一次，确认连得上再交给 systemd
```

`.env` 里比较重要的几项：

| 变量 | 说明 |
|---|---|
| `OWNER_OPEN_IDS` | 谁能指挥 Agent（逗号分隔）。留空＝**首次配置模式**：只回发送者的 open_id，不执行任何任务；填好后重启才干活 |
| `FEISHU_GROUP_ALLOWLIST` | 允许的群 `chat_id`，留空＝任意群都响应（主会话要 @ 机器人） |
| `FEISHU_GROUP_MENTION` | 群 @ 规则：`thread`（默认）＝群里主会话要 @、**话题里的回复免 @**；`always`＝所有群消息都要 @（排错/回滚用） |
| `FEISHU_MEDIA` | 收发图片/文件的总开关，默认 `on`；设 `off` 则既不下载入站附件，也不认 `MEDIA:` 标记（只当普通文本） |
| `FEISHU_INBOX_DIR` | 入站附件落盘目录，默认 `~/.local/state/feishu-agent/inbox`（一条消息一个子目录） |
| `FEISHU_INBOX_KEEP_DAYS` | 启动时清理早于 N 天的附件目录，默认 7（设 0 关闭清理） |
| `AGENT_CWD` | Agent 干活的工作目录，默认 `~/Development/hmelab`（记忆库）：`AGENTS.md`、`MEMORY.md`、`memory/` 和 `.agents/skills` 直接成为上下文 |
| `AGENT_SESSION_DIR` | 会话文件落盘位置，默认 `~/.local/state/feishu-agent/sessions`（`/sessions`、`/resume` 从这里找；重启默认续最近会话） |
| `AGENT_RESUME` | 启动/崩溃重启后是否续最近会话，默认 `on`；设 `off` 则每次开新会话（仍可 `/resume` 手动恢复） |
| `AGENT_STATE_FILE` | 运行期状态文件，默认 `~/.local/state/feishu-agent/runtime.json`，保存 `/model`、`/thinking`、`/cwd` 的覆盖 |
| `AGENT_MODEL` | 钉死默认模型，`provider/id` 写法，默认 `homelab/deepseek-flash`；不填用 pi 自己的默认模型；`/model reset` 回到这里 |
| `AGENT_ASR_CMD` | 本地语音转写命令（对下载的音频执行，支持 `{input}` 占位符；非 wav 先尝试 `AGENT_FFMPEG_BIN` 转 16k 单声道 wav） |
| `AGENT_ASR_URL` | OpenAI 兼容转写接口，如 `https://api.openai.com/v1/audio/transcriptions`；同时配了 CMD 和 URL 时先本地、失败回退 HTTP |
| `AGENT_ASR_API_KEY` | HTTP 转写接口的 Bearer token（可选） |
| `AGENT_ASR_MODEL` | HTTP 转写的 `model` 字段，默认 `whisper-1` |
| `AGENT_ASR_LANG` | HTTP 转写的 `language` 字段（可选） |
| `AGENT_ASR_TIMEOUT_SEC` | 单条语音转写超时秒数，默认 120 |
| `AGENT_FFMPEG_BIN` | ffmpeg 可执行文件，默认 `ffmpeg` |
| `FEISHU_SCHEDULE_FILE` | 定时任务落盘文件，默认 `~/.local/state/feishu-agent/schedules.json` |
| `FEISHU_SCHEDULE_TICK_MS` | 定时任务扫描间隔毫秒，默认 30000 |
| `FEISHU_SCHEDULE_GRACE_MS` | 错过触发的宽限毫秒，默认 300000；超过记 `missed` 不补跑 |
| `GUARD_TIMEOUT_SEC` | 确认超时秒数（默认 300，超时按拒绝） |
| `GUARD_ALLOW_ROOTS` | 允许直接写、不用确认的根目录（冒号分隔，默认跟随 `AGENT_CWD`；这里默认放宽到整个 `~/Development`） |
| `FEISHU_POLL_MS` | 补漏轮询间隔（毫秒，默认 15000；设 `0` 关掉，就只剩事件推送） |
| `FEISHU_POLL_CHATS` | 预置要轮询的会话：`chat_id:p2p` / `chat_id:group`，逗号分隔。事件送来过的会话会自动记住（落盘在 `~/.local/state/feishu-agent/chats.json`） |
| `FEISHU_SDK_LOG` | 设成 `debug` 能看到 SDK 的 ws 收帧、`safety: drop ...` 等原始日志（排错用，平时别开） |

> 变量统一用 `AGENT_*` 前缀，**不要**用 `PI_*`：那是 `pi` 自己注入给子进程的名字（`PI_MODEL`、`PI_SESSION_FILE`…），撞上会导致子进程抢当前会话。桥接在 spawn 时也会主动剥掉继承来的 `PI_*`。

### 默认在哪儿干活

- 工作目录 = `~/Development/hmelab`，所以“我上次改了什么”“按记忆规则来”这类话它能直接接上：项目指令（`AGENTS.md`）和记忆索引（`MEMORY.md`）由 `pi` 自动加载。
- 模型 = `homelab/deepseek-flash`（`~/.pi/agent/models.json` 里 `homelab` provider 的 `deepseek-flash`；该网关的 apiKey 是占位值，不需要真密钥）。`/status` 里能看到 `provider/id`。
- 运行期切换：聊天里发 `/model <provider/model>`、`/thinking <级别>`、`/cwd <目录>`，会落盘到 `AGENT_STATE_FILE`，重启后保留；`/model reset` 回到 `AGENT_MODEL`。`/cwd` 只允许 `GUARD_ALLOW_ROOTS` 内的目录，且会开新会话。

## 三、跑成常驻服务

```bash
mkdir -p ~/.config/systemd/user
cp systemd/feishu-agent.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now feishu-agent.service
loginctl enable-linger pengchang        # 没登录也保持运行
systemctl --user status feishu-agent.service
journalctl --user -u feishu-agent -f
```

> 服务跑着的时候**不要再 `npm start`**：两个进程各持一条长连接，飞书会把事件随机投给其中一个，表现就是一会儿有回复、一会儿没回复。调试时先 `systemctl --user stop feishu-agent`，完事再 `restart` 回来。

## 四、怎么用

| 操作 | 效果 |
|---|---|
| 直接发消息 | 给 Agent 下任务 |
| 群里发消息 | 主会话里要 `@机器人`；由这条消息延伸出的话题（thread）里可以直接回，不用再 @ |
| 引用某条消息 + `@机器人` | 被引用那条的正文会一起交给 Agent；被引用的是**图片/文件**时先下载到本地再把路径带上（卡片等仍是占位符），拉不到就按普通消息处理 |
| 发图片 / 文件给机器人（可带文字） | 附件下载到 `FEISHU_INBOX_DIR`，prompt 里给 Agent 完整的本地路径（一行一个，带大小），它能直接读图/读文件 |
| `/help` | 用法 |
| `/status` | 模型、是否在跑、排队数、会话文件 |
| `/stop` | 中止当前任务 |
| `/reset` | 清空上下文，开新会话 |
| `/sessions` | 列出当前工作目录的历史会话（序号、时间、名称、摘要） |
| `/resume <序号\|id 前缀\|路径>` | 恢复指定会话继续聊（有任务在跑时先 `/stop`） |
| `/model [provider/model\|短名\|reset]` | 查看/切换模型；不带参数列出可用模型，`reset` 回到 `AGENT_MODEL` |
| `/thinking [级别]` | 查看/切换思考强度（off/minimal/low/medium/high/xhigh/max） |
| `/cwd <目录>` | 切换工作目录（限制在 `GUARD_ALLOW_ROOTS` 内，开新会话） |
| `/schedule list` | 列出定时任务 |
| `/schedule add <分 时 日 月 周> <任务描述>` | 新增定时任务，到点把任务描述发给 Agent，结果回当前会话（话题里添加就回话题） |
| `/schedule on\|off\|rm <id>` / `/schedule run <id>` | 启用/停用/删除/立即触发定时任务 |
| 发语音给机器人（可选） | 需配置 `AGENT_ASR_CMD` 或 `AGENT_ASR_URL`；配置后下载为 `file` 资源并转写，转写文本随 prompt 交给 Agent；未配置时直接回复「未启用语音功能」，不下载也不入队 |
| 危险命令弹卡片 | 点「允许 / 本会话一直允许这一类 / 拒绝」，或直接回 `允许` / `拒绝` / 数字 |
| Agent 要一段文本输入 | 直接回一条文字即可 |
| 让 Agent 发图片/文件 | 它在回复里写一行 `MEDIA:/绝对路径` 即可：图片按扩展名内联显示（≤10MB），其它发出可下载的文件卡片（≤30MB），一轮最多 5 个 |

「在哪说就在哪回」：用户在**主会话**发消息，回执/进度/确认卡片都平铺回主会话；用户在**话题**里发消息，就整轮都待在同一个话题里（卡片不会跳到主会话去）。

确认卡片对应 `pi-extension/guard.ts` 里的规则：`rm -r/-f`、`sudo`、关机重启、`systemctl/service`、`dd/mkfs/fdisk`、`chmod -R/777`、`git push --force`/`reset --hard`、容器 `rm/prune`、`curl|sh`、`npm publish`、`DROP/TRUNCATE`、写 `/etc` 等系统路径、`kill -9`。`write`/`edit` 写到 `GUARD_ALLOW_ROOTS` 之外也会问。

## 五、安全边界（务必知道）

- **这是给 owner 的遥控器，不是多租户服务**：白名单外的消息全部静默丢弃（含卡片点击）。话题内免 @ 也只对白名单 open_id 生效。
- **定时任务会以 owner 身份自动执行**：`/schedule add` 的任务描述会直接作为 prompt 入队，不经过额外确认；只允许 owner 添加。
- **语音转写外发风险**：配置 `AGENT_ASR_URL` 时音频会发送到该 HTTP 服务；敏感语音请只用本地 `AGENT_ASR_CMD`。
- **确认 ≠ 沙箱**：guard 只按命令文本匹配，绕过去的写法（脚本文件里藏 `rm -rf`、拼接字符串）匹配不到。真要紧的隔离得靠单独用户/容器/VM。
- `pi` 以 `pengchang` 身份跑，能碰 `pengchang` 能碰的一切；`AGENT_CWD` 只影响工具默认目录，不限制访问范围。
- **媒体出站不限目录**：`MEDIA:/任意/路径` 都会被上传到飞书（只查“是不是普通文件”和大小）。如果不想让模型有能力往外发任意文件，就设 `FEISHU_MEDIA=off`；入站附件则只会落在 `FEISHU_INBOX_DIR` 里，文件名会清洗。
- 飞书侧 App Secret 等价于机器人身份，泄露就换新的。

## 六、开发

```bash
npm run typecheck          # tsc --noEmit
npm test                   # 97 条：guard 规则、卡片结构、补漏轮询、引用正文、媒体收发、cron/调度、会话扫描、ASR、Bridge 全流程（假 channel + 假 pi）
node scripts/probe-vision.mjs   # 探测本机哪些模型真能看图（只读，14 个候选逐个发测试图）
```

`tests/bridge.test.ts` 用假 channel/假 pi 跑完了白名单、排队、命令分支、确认卡片、文字兜底、进程崩溃通知；真正连飞书只需要填 `.env` 后 `npm start` 验证一次。

## 七、排错

| 现象 | 排查 |
|---|---|
| 启动就退出 | 看 `journalctl --user -u feishu-agent`；常见是 `.env` 缺项或 App ID/Secret 错 |
| 日志「非白名单用户」 | 把日志里的 open_id 加到 `OWNER_OPEN_IDS` 后重启 |
| 群里 @ 没反应 | 主会话里必须 @ 到机器人（`FEISHU_GROUP_MENTION=always` 时话题里也要 @）；群 `chat_id` 还得在 `FEISHU_GROUP_ALLOWLIST` 里（留空不限）；`journalctl` 里搜 `被策略拦下` |
| 话题里回复没反应 | 正常应该免 @ 直接处理；没反应先看 `journalctl` 有没有 `[feishu] 收到消息 … thread=`。`FEISHU_GROUP_MENTION=always` 时话题内也要 @，改回 `thread` 后重启 |
| 引用了消息，Agent 却说不知道引用了什么 | 引用正文要另外调 `im.v1.message.get` 去拉，缺 `im:message:readonly` 就只能降级：`journalctl` 里搜 `[quote]`。注意 `im:message.group_msg` 不管这个，它只管群消息补漏轮询 |
| 卡片按钮点了没反应 | 后台没订阅 `card.action.trigger` 回调；先用文字「允许」 |
| 发图片/文件给机器人，它说没看到内容 | 先分两层：`journalctl` 搜 `[media]` 看文件有没有落盘（下载失败会写 `[用户发来的图片]（下载失败…）`，缺 `im:resource` 报 234003/99991672）；落盘了还看不到，就是模型/元数据问题——跑 `node scripts/probe-vision.mjs` 确认模型真能看图，再看 `~/.pi/agent/models.json` 里该模型 `input` 有没有 `"image"`（pi 只在这个字段含 image 时才会把图发给模型，缺了就只剩一句 `Read image file [image/jpeg]`）。换模型改 `.env` 的 `AGENT_MODEL` |
| 让 Agent 发图，结果只回了一段文字 | 它得在回复里单独一行写 `MEDIA:/绝对路径`（提示词已通过 `--append-system-prompt prompts/media.md` 注入）；文件不存在/超 30MB 会回一条「⚠️ 附件没发出去」；`journalctl` 搜 `[media] 发送附件失败` |
| 启动日志里 `找不到媒体协议提示` | 部署时漏了 `prompts/` 目录（`systemd/feishu-agent.service` 跑的是仓库里的 `npm start`，正常不会漏）|
| 确认卡片压根没出现 | 卡片跟着你说话的位置走：主会话问就看主会话，话题里问就看那个话题。`journalctl` 里搜 `[ui] 已发` 能确认卡片到底发没发出去；`journalctl` 里搜 `[ui] 已发`。日志写 `没有活动对话，自动拒绝` 说明那条 ui 请求到达时桥接没在跑任务（多半是进程刚重启/双开） |
| 回执卡在「⏳ 处理中」不动 | 老版本 bug（收尾时在飞的那次编辑会重新排期）已在 `5f4b74b` 之后修掉；升级后 `systemctl --user restart feishu-agent` 即可 |
| 任务一直「⏳ 收到」 | `pi` 子进程挂了会自动重启，`/status` 看状态；`journalctl` 里搜 `[pi]` |
| 消息发出去了但完全没反应 | 先看 `journalctl` 有没有 `[feishu] 收到消息`。**有就是发送侧问题，没有就是事件没到本机**：`[poll] 补收到 N 条：事件没送到本机` 说明飞书漏推了（轮询已经兜住，最多慢 15s）；完全没有这行就先 `FEISHU_SDK_LOG=debug` 看有没有 ws 帧 |
| `[poll] 没有读取会话 … 权限（code 230027` | 应用缺读消息的权限：群里要 `im:message.group_msg`，去开发者后台「权限管理」加上并重新发版；暂时用不到就把那个群从 `FEISHU_POLL_CHATS` 里删掉 |
| 崩溃后 Agent 不记得刚才聊了什么 | 默认会续最近会话（`AGENT_RESUME=on`）；若设了 `off` 则重启开新会话。也可发 `/sessions` 再 `/resume <序号>` 手动恢复 |
| 语音消息没转写 | 语音默认关闭：需在 `.env` 配置 `AGENT_ASR_CMD` 或 `AGENT_ASR_URL` 并重启；未配置时机器人会回复「当前未启用语音功能」。本地命令需要能读音频，非 wav 会先调用 `AGENT_FFMPEG_BIN` 转码（失败则直接把原文件交给命令）；`journalctl` 搜 `[asr]` |
| 定时任务没触发 | 确认 `FEISHU_SCHEDULE_FILE` 可写、任务为启用状态；错过的触发超过 `FEISHU_SCHEDULE_GRACE_MS` 会记 `missed` 不补跑；`journalctl` 搜 `[schedule]` |
| `/stop` 之后下一条很慢 | 被中止那轮的工具进程（比如 `sleep`）还在跑，`pi` 会等它退完才接新任务 |
| 上下文串了 | `/reset`；或直接删 `AGENT_SESSION_DIR` 里的 `*.jsonl`（先停服务） |
