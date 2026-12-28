# feishu-agent 架构

配套阅读：[README](../README.md)（配置与排错）、`src/*.ts` 源码注释。

## 1. 部署视图与信任边界

```mermaid
flowchart LR
  subgraph cloud["飞书云 open.feishu.cn"]
    app["自建应用机器人<br/>(App ID / Secret)"]
  end

  subgraph host["本机 —— 以 pengchang 身份运行，systemd --user"]
    subgraph proc["feishu-agent 进程（Node，单进程单事件循环）"]
      idx["index.ts<br/>启停编排 · 信号处理"]
      br["bridge.ts<br/>路由 · 串行队列 · 进度 · 卡片交互 · 命令"]
      pl["poll.ts<br/>补漏轮询 · 会话注册表"]
      pr["pi.ts<br/>pi RPC 子进程管理"]
      cd["cards.ts<br/>卡片构造 · 文本切分"]
      cf["config.ts<br/>.env → 配置"]
      rt["runtime.ts<br/>运行期 model/thinking/cwd"]
      ss["sessions.ts<br/>历史会话扫描/恢复"]
      asr["asr.ts<br/>语音转写（CMD/HTTP）"]
      sch["cron.ts + schedule.ts<br/>定时任务存储/调度"]
    end

    subgraph child["pi 子进程（--mode rpc，cwd=AGENT_CWD）"]
      ag["pi Agent 循环<br/>工具调用 · 模型请求"]
      gd["pi-extension/guard.ts<br/>危险操作确认"]
    end

    fs["文件系统<br/>~/Development/hmelab …"]
    gw["模型网关<br/>homelab/deepseek-flash …"]
    st["~/.local/state/feishu-agent/<br/>sessions/ · chats.json · runtime.json · schedules.json · inbox/"]
  end

  user(["owner（白名单 open_id）"])

  user ==> app
  app -->|"WS 长连接：事件下行"| br
  br -->|"WS 长连接：消息上行"| app
  pl -->|"HTTP im.v1.message.list"| app
  br --> pr
  pr -->|"stdin 命令"| ag
  ag -->|"stdout 事件"| pr
  ag --> gd
  ag --> fs
  ag --> gw
  pr --> st
  pl --> st
```

三条信任边界：

1. **人 → 飞书**：`OWNER_OPEN_IDS` 白名单。白名单外的消息和卡片点击**静默丢弃**（只落一条 warn 日志）。白名单为空时进入「首次配置模式」，只回 open_id、不执行任何任务。
2. **飞书 → 本机进程**：长连接由我们主动发起，不开任何入站端口。
3. **Agent → 系统**：`guard.ts` 只做**文本匹配式拦截**，不是沙箱。`AGENT_CWD` 只决定工具默认目录，不限制访问范围；`pi` 能碰 `pengchang` 能碰的一切。

## 2. 模块依赖

```mermaid
flowchart TD
  idx["index.ts"] --> cf["config.ts"]
  idx --> br["bridge.ts"]
  idx --> pr["pi.ts"]
  idx --> lg["log.ts"]
  br --> cf
  br --> cd["cards.ts"]
  br --> pl["poll.ts"]
  br --> pr
  br --> lg
  br --> md["media.ts"]
  br --> rt["runtime.ts"]
  br --> ss["sessions.ts"]
  br --> asr["asr.ts"]
  br --> cron["cron.ts"]
  br --> sch["schedule.ts"]
  sch --> cron
  pl --> lg
  pr --> cf
  pr --> lg
  pr --> rt

  br -. "LarkLike 接口（可注入假 channel）" .-> sdk["@larksuiteoapi/node-sdk"]
  pr -. "PiLike 接口（可注入假 pi）" .-> pin["pi 可执行文件"]
  gd["pi-extension/guard.ts"] -. "由 pi 加载，不经由本进程 import" .-> pin
  md -. "prompts/media.md 通过 --append-system-prompt 注入" .-> pin
```

两个接口 `LarkLike` / `PiLike` 存在的唯一目的是让 `tests/bridge.test.ts` 用假 channel + 假 pi 跑全流程，不必连飞书。

## 3. 一轮任务（正常路径）

```mermaid
sequenceDiagram
  autonumber
  actor U as owner
  participant F as 飞书云
  participant B as bridge.ts
  participant C as poll.ts
  participant P as pi.ts
  participant A as pi 子进程
  participant G as guard.ts

  U->>F: 发一条消息
  par 事件路径（正常情况下）
    F-->>B: im.message.receive_v1
  and 补漏路径（事件丢了时，≤15s）
    C->>F: im.v1.message.list
    F-->>C: items[]
    C->>B: deliver(归一化消息)
  end
  B->>B: 去重（IdRing）→ @ 判定 → 白名单 → 命令分支
  B->>F: 发回执「⏳ 收到」→ 记下 message_id  B->>P: run(prompt)  ← 有引用时带「[引用 · 身份] + 正文」块
  P->>A: prompt 命令（JSONL）
  loop 执行期间
    A-->>P: text_delta / tool_execution_start|end
    P-->>B: onDelta / onToolStart / onNotice
    B->>F: editMessage 原地刷新进度（退避 2s→15s）
    opt 危险命令
      A->>G: tool_call
      G-->>A: extension_ui_request
      A-->>P: extension_ui_request
      P-->>B: ui_request
      B->>F: 发确认卡片
      U->>F: 点「允许 / 拒绝」或回文字
      F-->>B: card.action.trigger 或 message
      B->>P: respondUi(id, payload)
      P->>A: extension_ui_response
    end
  end
  A-->>P: agent_settled
  P-->>B: run() 返回 RunResult
  B->>F: editMessage 回执改写成「✅ 完成 · Ns · M 步」
  B->>F: 发 markdown 结果（超 3500 字自动切分，代码块不切断）
  opt 结果里有 MEDIA:/绝对路径
    B->>F: image.create / file.create 上传后发图片或文件消息
  end
```

入站图片/文件（在回执之前）：

```mermaid
sequenceDiagram
  autonumber
  participant F as 飞书云
  participant B as bridge.ts
  participant M as media.ts (Inbox)
  participant A as pi 子进程

  F-->>B: message.receive_v1（resources=[{type,file_key,fileName}]）
  B->>B: 先剥掉 ![image](key) / <file .../> 占位符
  B->>F: messageResource.get(type, message_id, file_key)
  F-->>B: 二进制流
  B->>M: writeFile(<inbox>/<message_id>/<n>_<name>)
  B->>A: prompt + "[用户发来的图片] /path (1.2 MB)"
```

要点：

- **串行**：`Bridge.jobChain` 是一条 promise 链，同一时刻只有一个 `pi.run()`；后来的消息先回「⏳ 已排队（前面还有 N 个任务）」。SDK 自带的 `chatQueue` 被刻意关掉——它会把卡片点击也一起堵住。定时任务到点也走同一条队列。
- **会话续聊**：启动时若 `AGENT_RESUME=on`，从 `AGENT_SESSION_DIR` 找当前工作目录最近的会话，把 `--session <path>` 传给 `pi`；崩溃自动重启同理。`/sessions` 列出会话，`/resume <序号|id 前缀|路径>` 通过 RPC `switch_session` 切换；`/reset` 用 `new_session` 开新会话。
- **运行期覆盖**：`/model`、`/thinking`、`/cwd` 成功后写入 `runtime.json`；重启时 `PiRpc` 用覆盖值重建子进程参数。`/cwd` 只接受 `GUARD_ALLOW_ROOTS` 内目录，并强制新会话；重启失败会回滚状态。
- **语音**：入站 `resources` 中 `type=audio` 的资源下载时参数用 `type=file`（飞书资源接口只认 image/file），然后交给 `asr.ts`：先本地命令（非 wav 先 ffmpeg 转 16k 单声道 wav），失败回退 OpenAI 兼容 HTTP；转写文本写进 prompt。语音是可选功能：未配置任何处理程序时，收到语音消息直接回复「未启用语音功能」并结束，不下载也不入队。
- **定时任务**：`ScheduleStore` 把任务原子写入 `schedules.json`；`ScheduleRunner` 每 `FEISHU_SCHEDULE_TICK_MS` 扫一次，基于 `lastRunAt ?? createdAt` 计算下一次触发，超过 `FEISHU_SCHEDULE_GRACE_MS` 记 `missed` 跳过；到点把任务描述合成一条消息走 `enqueue`，结果回到添加任务时的会话/话题。
- **落位**：「在哪说就在哪回」。`anchorOf(msg)` 只看 `threadId`/`rootId`：话题里发的就 `replyInThread: true`，主会话发的就平铺（引用回复 `parentId` 不算话题）。整轮的进度、卡片、结果都跟着同一个锚点。
- **@ 判定**：SDK 的 `requireMention` 已关掉（否则话题里的回复在 SDK 层就被丢），由 `Bridge.mentionOk()` 接管：私聊一律处理；群主会话必须 @；话题里的消息免 @（`FEISHU_GROUP_MENTION=always` 可关掉这条放宽）。`poll.ts` 的 `groupMessageAllowed()` 用同一套规则。
- **引用**：飞书的回复消息只给 `parent_id`，正文不在事件里。`QuoteFetcher` 用 `im.v1.message.get` 把被引用那条拉下来，拼成 `[引用 · 你/机器人/其他成员]` + 正文塞到 prompt 前面；拉不到（缺权限）只 warn 一次，本条按无引用处理。命令与确认文字不吃这个前缀。被引用的是图片/文件时，`quote.ts:resourceOf()` 取出 `file_key`，由 `Bridge.saveResource()` 下载到 inbox，引用块里写成 `[图片] /path`。
- **媒体收发**：出站用文本协议 `MEDIA:/绝对路径`（`prompts/media.md` 通过 `--append-system-prompt` 注入告诉模型）：`media.ts:parseOutbound()` 把标记行从正文删掉，按扩展名分流成图片（≤10MB 内联）或文件消息，一轮最多 5 个，失败回一条「⚠️ 附件没发出去」。入站把 `resources` 下载到 `Inbox`（`<inbox>/<message_id>/<n>_<safe-name>`，启动时按 `FEISHU_INBOX_KEEP_DAYS` 清理），把**本地路径**写进 prompt——模型靠 `read` 自己看图。`FEISHU_MEDIA=off` 整块关闭（不下载、不解析）。
- **收尾**：`Progress.stop()` 先置 `done`，`finish()` 等在飞的那次编辑落地再写总结，否则旧进度会把总结盖回去（`5f4b74b` 修的 bug）。

## 4. 进度回执状态机（飞书单条消息 20 次编辑上限）

```mermaid
stateDiagram-v2
  [*] --> Running: 回执发送成功，拿到 message_id
  Running --> Running: 每 tick editText()<br/>间隔 = 2s × 2^n，封顶 15s
  Running --> Exhausted: 返回 "reached the number of times"
  Exhausted --> Fallback: 改发新消息，<br/>之后进度与结果都走新消息
  Running --> Settled: agent_settled（或 /stop → aborted）
  Fallback --> Settled
  Settled --> [*]: finish() 写总结<br/>（原地编辑，用尽则新消息）
```

退避倍率上限 `PROGRESS_BACKOFF_CAP = 7.5`，即 2s → 15s，把 20 次额度摊到更长的任务上；进度内容保留最近 3 步工具、最后一条告警、输出尾巴 400 字。

## 5. 补漏轮询（为什么存在）

实测结论：飞书事件推送**不是 100% 可靠**——长连接全程没断、SDK 无 stale/duplicate 日志、journald 无抑制，私聊连发 10 条本机只收到 3 条 ws 帧。这侧改不了，所以加一条兜底路径。

```mermaid
flowchart LR
  ev["事件路径<br/>onMessage → eventIds.add"] --> H["handleIncoming"]
  poll["每 FEISHU_POLL_MS<br/>pollChat(chatId)"] --> L["im.v1.message.list<br/>ByCreateTimeDesc, 20 条"]
  L --> N{"toNormalized<br/>文本/图片/文件 & 用户 & 群消息：@bot 或话题内"}
  N -- 否 --> X["丢弃"]
  N -- 是 --> T{"create_time > 基线?"}
  T -- 否 --> X
  T -- 是 --> D{"eventIds / polledIds<br/>已处理?"}
  D -- 是 --> X
  D -- 否 --> H
  H --> Y["白名单 → 命令 → 队列"]
```

- **基线**：每个会话首轮只记基线时间戳，避免一上线把历史消息当新任务重跑。
- **媒体**：图片/文件消息也会补收——`toNormalized` 从 `body.content` 里挖出 `image_key` / `file_key` 填进 `resources`，交给 bridge 走同一套下载流程。
- **去重**：`eventIds` / `polledIds` 两个 `IdRing`（各 2000 条），事件迟到了也不会跑第二遍。
- **会话来源**：`FEISHU_POLL_CHATS` 预置 + 事件送过的会话自动记录，落盘在 `chats.json`。
- **权限失败**：错误码 230027/230002/230013 视为「应用没读消息权限」，该会话记入 `disabled` 永久跳过，不刷日志。

## 6. 确认卡片往返

```mermaid
sequenceDiagram
  autonumber
  participant A as pi 子进程
  participant G as guard.ts
  participant P as pi.ts
  participant B as bridge.ts
  participant F as 飞书
  actor U as owner

  A->>G: tool_call（bash / write / edit）
  alt 命中规则且不在允许目录
    G->>G: ctx.ui.select(title, [允许, 本会话放行, 拒绝], {timeout})
    G-->>A: extension_ui_request
    A-->>P: stdout JSONL
    P-->>B: emit ui_request
    B->>B: pendingUi.set(id, …)，卡片跟着 activeAnchor
    B->>F: 发卡片（最多 5 个按钮）
    U->>F: 点按钮 / 回「允许」
    F-->>B: card.action.trigger / message
    B->>B: 二次校验白名单 → resolvePending
    B->>P: respondUi(id, {confirmed|value|cancelled})
    P->>A: extension_ui_response
    B->>F: updateCard 改写成决定后的卡片
    G-->>A: 放行 or {block: true, reason}
  else 未命中
    G-->>A: undefined（直接放行）
  end
```

- **兜底**：没有 UI（`ctx.hasUI === false`）时，危险动作一律 block（fail-safe）。
- **超时**：`GUARD_TIMEOUT_SEC`（默认 300s）由 guard 传给 `ctx.ui`，同时也体现在卡片 footer；`pendingUi` 另有 `+15s` 的安全计时器清理残留。
- **两种确认方式**：卡片按钮走 `card.action.trigger` 回调（需要在飞书后台订阅它到长连接；平台不支持时按钮无效），文字「允许 / 拒绝 / 数字」始终可用。
- **本会话放行**：选「本会话一直允许这一类」后，该规则名进入 guard 进程内的 `allowedKinds`，只活到 pi 子进程退出。

## 7. pi 子进程生命周期

```mermaid
stateDiagram-v2
  [*] --> Spawning: spawn(pi --mode rpc …)
  Spawning --> Ready: get_state 握手成功
  Spawning --> Backoff: 握手失败 / 进程异常退出
  Ready --> Busy: agent_start
  Busy --> Ready: agent_settled
  Ready --> Backoff: 进程异常退出（有活动任务时通知用户）
  Busy --> Backoff: 进程异常退出（通知用户后重启）
  Backoff --> Spawning: delay = min(1s × 2^n, 30s)
  Backoff --> [*]: closing（SIGTERM 收尾）
  Ready --> [*]: closing
```

- 重启后是**新会话**：上下文不续，`sessionDir` 里的 jsonl 只用于事后翻查。
- 启动时会把继承来的 `PI_*` 环境变量全部剥掉——否则子进程会以为自己是当前会话，去抢同一个 session 文件。
- 命令超时：普通命令 30s，`get_state` 60s，`prompt` 300s（等 `agent_settled` 兜底）。

## 8. 关键不变量（改代码时别破坏）

| 不变量 | 位置 |
|---|---|
| 入站消息一律先落日志，再判白名单 | `Bridge.handleIncoming` |
| 同一时刻只有一个 `pi.run()` | `Bridge.jobChain` |
| 收尾后不得再对回执消息发起任何编辑 | `Progress.done` |
| 卡片与进度必须落在本轮 `activeAnchor` | `Bridge.activeAnchor` |
| 事件路径与轮询路径共用同一去重集合 | `Bridge.eventIds` / `polledIds` |
| 配置变量统一 `AGENT_*` 前缀，不用 `PI_*` | `config.ts` / `pi.ts:buildChildEnv` |
| 飞书侧只留白名单出口，不开入站端口 | `createFeishuChannel` 的 `policy` |
| 确认/命令消息不下载附件（只认文字） | `Bridge.handleIncoming` 的分支顺序 |
| 附件下发前必须过 `stat` + 大小校验；任何单个附件失败不能拖死整轮 | `Bridge.sendAttachments` |
| 入站附件只能落在 `FEISHU_INBOX_DIR` 里（文件名清洗、一消息一目录） | `media.ts:Inbox.destFor` / `safeFileName` |
| 模型能「看到」图片的前提是 `~/.pi/agent/models.json` 里该模型 `input` 含 `image`（pi 客户端据此决定是否发 `image_url`） | `scripts/probe-vision.mjs` 探测 |
