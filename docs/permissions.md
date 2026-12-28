# 飞书应用权限清单（feishu-agent 当前运行所需）

> 适用版本：本仓库 `main`（含「话题免 @」「引用正文」「图片/文件/语音收发」「会话恢复」「定时任务」）。
> 数据来源：2026-12-11 用 `application.v6.app_versions` 拉取的线上版本真实授权列表 + 本机实测。
> 应用：`cli_aa53398758b9dc02`，线上版本 `1.0.0`（`oav_306f16a8289971a15cd4a50066ff88b4`）

一句话结论：**必需 6 个权限 + 1 个事件订阅 + 卡片回调**；群里补漏轮询要额外加 `im:message.group_msg`（不加只影响补漏，不影响正常对话）。

---

## 1. 应用能力与连接方式（不是权限，但没有就跑不起来）

| 项 | 要求 | 说明 |
|---|---|---|
| 机器人能力 | 已开启 | 所有收发都以机器人身份进行，发送 API 全部要求此能力 |
| 长连接（WebSocket） | 已开启 | `src/index.ts` 用 `WSClient` 收事件，不暴露公网、不需要回调域名 |
| 事件订阅方式 | 长连接 | 开发者后台「事件与回调 → 事件配置」选长连接 |
| 卡片回传交互 | 已开启 | 危险命令的「允许 / 拒绝」靠 `card.action.trigger`，走同一条长连接；关了按钮就点不动 |

---

## 2. 必需权限（缺任一项，核心功能直接不可用）

| scope | 后台中文名（约） | 用在哪 | 缺了会怎样 |
|---|---|---|---|
| `im:message:send_as_bot` | 以应用的身份发消息 | 所有发送：回执「⏳ 收到」、进度、结果、卡片（`message.create` / `message.reply`） | 收得到消息但一个字都发不回去 |
| `im:message:update` | 更新消息 | 原地刷新进度回执（`message.update`）、点击后改写卡片（`message.patch`） | 每条进度只能重发新消息，飞书 20 次编辑额度也白搭；卡片点完状态不更新 |
| `im:message:readonly` | 获取单聊、群组历史消息 | 引用回复时拉被引用那条（`message.get`） | 引用块静默降级：任务照跑，但 Agent 看不到被引用的内容 |
| `im:message.p2p_msg:readonly` | 读取用户发给机器人的单聊消息（历史权限） | 私聊补漏轮询（`message.list`，`container_id_type=chat`） | 私聊事件丢一条就真丢（无兜底路径） |
| `im:resource` | 获取与上传图片或文件资源 | 入站：下载用户发来的图片/文件/语音（`messageResource.get`，语音下载时 `type` 用 `file`）；出站：上传图片/文件（`image.create` / `file.create`） | 图片/文件/语音收不到、也发不出去（引用图片只剩 `[图片]`）；缺了会报 234003 / 99991672 |

> 说明：`im:message`（获取与发送单聊、群组消息）是较老的聚合权限，本应用历史上也授了。新应用可以只按上表逐项申请；若已授 `im:message`，发送/编辑一般也能覆盖，但**编辑与补漏仍建议显式申请上表项**，避免后台改权限组时被动失效。

## 3. 可选权限（只影响增强路径，缺了会降级）

| scope | 用在哪 | 缺了会怎样 |
|---|---|---|
| `im:message.group_msg` | 群消息补漏轮询（`message.list` 读群） | `code 230027`，那个群只能靠事件推送；`poll.ts` 会报一次「没有读取会话 … 的权限」后停止轮询它。**不影响**正常对话、话题免 @、引用正文 |
| `im:message.group_at_msg:readonly` | 群内 @ 机器人的消息（事件/轮询过滤的辅助） | 不需要：@ 判定在桥接层用事件里的 mention 信息自己算 |
| `cardkit:card:write` / `cardkit:card:read` | 卡片实体（卡片 2.0，`cardkit` 流式更新） | 不需要：本项目发的是普通 JSON 卡片，用 `im:message:update` 就够了 |
| `contact:contact.base:readonly` | 解析发送者昵称（SDK 的 `resolveSenderName`） | 不需要：引用块只标「你 / 机器人 / 其他成员」，不查通讯录 |

## 4. 已授权但本项目不用（可按最小权限原则回收）

| scope | 原本用途 |
|---|---|
| `im:chat:read` / `im:chat:update` / `im:chat:create` | 群信息读写、建群 |
| `im:chat.members:bot_access` | 机器人身份管理群成员 |
| `im:message.group_at_msg.include_bot:readonly` | 群内含机器人自身的 @ 消息读取 |
| `im:message:send_multi_users` / `im:message:send_sys_msg` | 批量发消息 / 系统身份发消息 |
| `im:message.pins:read` / `im:message.pins:write_only` | 消息 Pin |
| `im:message.reactions:read` / `im:message.reactions:write_only` | 表情回复 |
| `application:bot.basic_info:read` / `application:application:self_manage` / `application:bot.menu:write` | 应用自身信息、机器人菜单 |
| `application:app_slash_command:read` / `:write` | 应用快捷指令（`/help` 之类走的是普通消息，不走快捷指令） |
| `docx:*` / `docs:document.comment:*` / `drive:drive.metadata:readonly` / `wiki:node:read` | 文档读写与评论（Agent 真要读写文档时由 pi 侧的命令行处理） |
| `offline_access` | 离线刷新 token（本服务只用 tenant token） |

---

## 5. 事件订阅清单

已订阅 6 个事件，本桥接实际用到 3 个：

| 事件 | 类型 | 用途 | 是否必需 |
|---|---|---|---|
| 接收消息 | `im.message.receive_v1` | 所有入站消息（任务、`/命令`、确认文字） | ✅ |
| 机器人进群 | `im.chat.member.bot.added_v1` | 进群自动发欢迎语 | ⚠️ 可选 |
| 机器人被移出群 | `im.chat.member.bot.deleted_v1` | 仅日志 | — 可留可删 |
| 消息被 reaction | `im.message.reaction.created_v1` | 未使用 | 可删 |
| 消息被取消 reaction | `im.message.reaction.deleted_v1` | 未使用 | 可删 |
| 文档评论通知 | `drive.notice.comment_add_v1` | 未使用 | 可删 |
| 卡片回传交互 | `card.action.trigger`（回调） | 「允许 / 拒绝」按钮、选择题 | ✅ |

---

## 6. 实测状态（2026-12-11，与本清单一致）

| 调用 | 接口 | 结果 |
|---|---|---|
| 发送文本/卡片 | `im/v1/messages`（create/reply） | ✅ 正常 |
| 编辑进度、更新卡片 | `PATCH im/v1/messages/:id` | ✅ 正常 |
| 拉单条消息（引用） | `GET im/v1/messages/:id` | ✅ 正常，**群里的消息也能读** |
| 列私聊消息（补漏） | `GET im/v1/messages?container_id=oc_664d…` | ✅ 正常 |
| 列群消息（补漏） | `GET im/v1/messages?container_id=oc_3874…` | ❌ `230027 Lack of necessary permissions, ext=need scope: im:message.group_msg` |
| 下载消息里的资源 | `GET im/v1/messages/:id/resources/:key?type=image\|file` | ✅ 正常（`im:resource`）；语音消息也走 `type=file`；只收 ≤100MB，合并转发/卡片内的资源报 `234043` |

结论：**引用正文不需要 `im:message.group_msg`**（`message.get` 只读单条，走的是 `im:message:readonly`）；`im:message.group_msg` 只解决「群消息事件丢了靠轮询补」这一条路径。

---

## 7. 补齐权限的步骤

1. 开发者后台 → 应用 `cli_aa53398758b9dc02` → **权限管理** → 搜索 scope 添加（群补漏轮询搜 `im:message.group_msg`）。
2. **创建版本并发布**，由企业管理员审核通过（只改权限不发布会不生效，这是最常见的踩坑）。
3. 本机重启桥接：`systemctl --user restart feishu-agent`。
4. 验证：`journalctl --user -u feishu-agent -f`，搜 `[poll]` / `[quote]`；不再出现 `230027` 即生效。

## 8. 自检脚本（只读，不打印密钥）

```bash
cd ~/Development/feishu-agent
APP_ID=$(grep '^FEISHU_APP_ID=' .env | cut -d= -f2)
APP_SECRET=$(grep '^FEISHU_APP_SECRET=' .env | cut -d= -f2)
TOKEN=$(curl -s -X POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal \
  -H 'Content-Type: application/json' \
  -d "{\"app_id\":\"$APP_ID\",\"app_secret\":\"$APP_SECRET\"}" | jq -r .tenant_access_token)

# 1) 线上版本到底授了哪些权限（权威清单）
curl -s "https://open.feishu.cn/open-apis/application/v6/applications/$APP_ID/app_versions?lang=zh_cn&page_size=1" \
  -H "Authorization: Bearer $TOKEN" | jq -r '.data.items[0].scopes[]'

# 2) 私聊补漏能不能读
curl -s "https://open.feishu.cn/open-apis/im/v1/messages?container_id_type=chat&container_id=oc_664ddc0327ff1dc280caca1d4e51734f&page_size=1" \
  -H "Authorization: Bearer $TOKEN" | jq -c '{code, msg}'

# 3) 群消息能不能读（报 230027 就是缺 im:message.group_msg）
curl -s "https://open.feishu.cn/open-apis/im/v1/messages?container_id_type=chat&container_id=oc_387427bb4cfe6b01defc57d56fce11bd&page_size=1" \
  -H "Authorization: Bearer $TOKEN" | jq -c '{code, msg}'
```

## 9. 错误码对照

| 现象 | 含义 | 处理 |
|---|---|---|
| `230027 ext=need scope: im:message.group_msg` | 缺群消息读取权限 | 按第 7 节加权限并发版；或把该群从 `FEISHU_POLL_CHATS` 删掉 |
| `234043` | 消息里拿不到该资源 | 合并转发子消息 / 卡片里的图片拿不到，属飞书接口限制；任务会带「下载失败」继续跑 |
| 下载资源 `234003` / `99991672` 类 | 缺 `im:resource`（或未发版生效） | 加权限 → 发布 → 重启；`FEISHU_MEDIA=off` 可先绕过 |
| 上传图片/文件失败 `234001` / `234002` 类 | 文件超限或类型不支持 | 图片 ≤10MB、文件 ≤30MB；超限的图片会自动改走文件消息 |
| 发消息 `230013 / 230020` 类错误 | 机器人不在会话、或缺发送权限 | 确认机器人在群里 + `im:message:send_as_bot` 已发版生效 |
| 点卡片按钮没反应 | 卡片回调没开 / 不是长连接 | 后台「事件与回调 → 回调配置」确认 `card.action.trigger` 走长连接 |
| 日志里 `[quote] 拉取被引用消息失败`（只出现一次） | 缺 `im:message:readonly` 或被引用消息已撤回 | 引用块降级，任务照常跑；补权限即可 |
