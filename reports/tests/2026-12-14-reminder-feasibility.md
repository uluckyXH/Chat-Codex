# 一句话提醒的可行性核验

**历史记录。** 本轮只有模拟模型数据。真实 Codex 动态工具与实际计时的验证见[新实验记录](codex-reminder-tools-and-weixin.zh-CN.md)。

[设计及开发计划](../../docs/2026-12-14-natural-language-reminders.zh-CN.md) · [两种渠道的离线预览](../../docs/prototypes/reminders.zh-CN.html)

核验基线为 Chat-Codex [`5783d17`](https://github.com/uluckyXH/Chat-Codex/commit/5783d1777c1778efd97ee1aecfeca7137ba2a9be)。以下区分源码已具备的能力、离线实测和未验证的线上行为。时间例子使用指定的参考时钟，版本按本次实际读取值记录。

## Codex 能提供什么

本地 `references/openai-codex` 通过 `git pull --ff-only --no-rebase` 快进 25 个提交，从 `f8cc658d` 到 [`a75f23f4`](https://github.com/openai/codex/commit/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2)。本地 HEAD、跟踪分支及远端 main 相同。本机 `codex --version` 和 [npm 稳定版](https://registry.npmjs.org/@openai/codex/0.180.0) 均为 0.180.0。未替换全局可执行文件。

[官方 Scheduled tasks 说明](https://developers.openai.com/codex/app/automations/)明确 CLI 不提供 Scheduled 管理界面。另对照 [App Server 文档](https://developers.openai.com/codex/app-server/)、[RPC 方法定义](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/codex-rs/app-server-protocol/src/protocol/common.rs)与实际导出的 schema。本次三份方法清单都没有通用的定时任务创建、列举、取消或到点推送 RPC。

| 样本 | 客户端请求 | 服务端请求 | 通知 | 相比仓库固定样本 |
| --- | --- | --- | --- | --- |
| 本机 0.180.0 默认 | 114 | 10 | 90 | 与 `0.180.0-default` 的方法及受检字段一致 |
| 本机 0.180.0 实验 | 200 | 10 | 90 | 与 `0.180.0-experimental` 一致 |
| 参考主线 a75f23f4 | 114 | 10 | 91 | 与 `main-f8cc658d` 一致 |

### 容易误判的入口

| 源码入口 | 实际用途及取舍 |
| --- | --- |
| [插件中的 ScheduledTaskSummary](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/codex-rs/app-server-protocol/src/protocol/v2/plugin.rs#L780-L821) | 提供周期模板信息。核对[插件处理器](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/codex-rs/app-server/src/request_processors/plugins.rs#L1247)，本地插件详情中对应项为空。不能从模板推导执行服务 |
| [自动化历史与 turn 元数据](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/codex-rs/app-server/README.md#delivered-prompts-in-turn-summaries) | `toolOutput.kind=automation` 标注已经送来的提示及历史显示。没有注册未来触发时间的效果 |
| [TypeScript SDK](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/sdk/typescript/README.md#L38-L50) 的 `queueContext` 和 [thread queue](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/codex-rs/app-server/src/request_processors/thread_queue_processor.rs) | 前者积累输入。实验版 `thread/queue/add`、`thread/queue/start` 处理排队提交，没有时区、到期时刻或重复规则。项目的 [TurnScheduler](../../src/bridge/turn-scheduler.ts) 也只负责并发 |
| [sleep 工具](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/codex-rs/core/src/tools/handlers/sleep.rs#L28-L57) | 单次上限 12 小时，活动轮次收到新输入会提前结束。无法满足跨重启、并行聊天、每周重复等要求 |
| [最新 SDK 的动态工具重连](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/sdk/typescript/README.md#L123-L141) | 恢复时重新关联原有工具的处理函数。工具定义仍受原线程约束。Chat-Codex 当前直接使用 stdio RPC，[未开放普通线程的动态工具调用](../../src/codex/app-server/server-request-mapper.ts)。不把自然语言提醒入口绑定在已有线程能否新增工具上 |
| [当前后台轮次路由](../../src/bridge/background-turns.ts#L247-L248) | 取进程内最新消息与目标。重启后不可靠，定时提醒必须另存目标身份 |

### 真实 CLI 回环实验

用本项目 [AppServerRpcClient](../../src/codex/app-server/rpc-client.ts) 启动本机 CLI，使用空的临时 HOME、CODEX_HOME 和工作目录，连接仅监听回环地址的模拟 Responses 服务。依据[上游隔离约束](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/codex-rs/app-server/README.md#isolated-dynamic-tools-experimental)与[上游测试](https://github.com/openai/codex/blob/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2/codex-rs/app-server/tests/suite/v2/dynamic_tools.rs#L76-L151)验证以下步骤。

1. 握手启用实验 API。`thread/start` 设置临时线程、隔离工具、空环境、空工具列表、明确的基础及开发者指令、只读沙箱。只有收到 `isolatedDynamicTools=true` 和 `thread.ephemeral=true` 才发送样例。
2. `turn/start` 传入「隔仨钟头叫我收衣服」与只允许类型、时长、正文的 `outputSchema`。在本机模拟服务检查到一次请求、零工具和 `json_schema` 格式。
3. 模拟服务固定返回 180 分钟、收衣服的候选。CLI 正常结束，收到的结构与预设一致，没有服务端工具请求。共用同一 RPC 层即可验证这条路径，未向外部模型发送用户内容。

**实验只证明隔离和结构化输出可以传通。** 180 分钟是本地预设结果，不代表模型已经理解方言。还需对口语、否定、引用、复合指令单独评测。实际模型提供方可能不支持严格结构，老 CLI 也可能忽略实验字段。任何隔离条件不满足都退回本地解析和追问。

## 渠道探针

使用真实 TypeScript 适配器编译产物。微信用虚拟账号、内存账户存储和拦截所有 HTTP 的假 fetch，关闭轮询并把延迟设为零。飞书用 [FakeFeishuTransportFactory](../../tests/helpers/feishu-fakes.ts)。没有使用用户登录态，没有向微信、飞书或真实模型发请求。

### 微信私聊

腾讯的 [插件稳定包 2.4.10](https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/2.4.10) 与项目协议上报值一致。本轮另取上游 [`ffc7ae16`](https://github.com/Tencent/openclaw-weixin/tree/ffc7ae1686e84da944579af37f4fbef522183688) 源码核对。

- [渠道代码](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/src/channel.ts#L250-L296) 明确考虑了 cron 产生的消息，要求指定接收者及账号。调度由宿主承担，实际发出仍用 `POST /ilink/bot/sendmessage`。
- [协议说明](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/docs/protocol_zh_CN.md#L410-L449) 建议回传对应上下文。无令牌时插件仍可尝试请求，但没有服务端接受保证。[上游缓存逻辑](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/src/messaging/inbound.ts#L108-L143) 专门在其他进程发送时尝试恢复令牌。不能据此推断长期有效。
- [问题 309](https://github.com/Tencent/openclaw-weixin/issues/309)、[问题 286](https://github.com/Tencent/openclaw-weixin/issues/286) 报告了不同间隔的拒收。[问题 310](https://github.com/Tencent/openclaw-weixin/issues/310) 报告过成功码却未在手机看到消息。它们是社区个案，没有给出官方统一时限或额度。不能保证三分钟一定送达，也不能据此认定几小时后一定失败。

[Chat-Codex 的上下文缓存](../../src/channels/weixin/weixin-adapter.ts#L334-L351)按账号、聊天和对端保存在内存，停止会清空。当前[发送及重试](../../src/channels/weixin/weixin-adapter.ts#L876-L921)和[API 成功判断](../../src/channels/weixin/weixin-api.ts#L397-L403)有下列行为。

| 注入条件 | 观察结果 | 对设计的影响 |
| --- | --- | --- |
| 全新适配器，无上下文，模拟平台给出成功和消息 ID | 能构造不带令牌的文字请求 | 只证明客户端能构造，不说明真实平台允许 |
| 已有同用户可信上下文 / 缓存属于另一人 | 分别带令牌 / 不借用另一人令牌 | 到点再关联最新可信上下文 |
| 持续返回 `ret=-2` | 现有普通发送共三次，前两次有令牌，最后一次省略，复用同一客户端 ID | 属于当前程序重试逻辑，不能当成微信允许主动发三次。定时通知需单独约束尝试策略 |
| `ret=0` 无 ID 或 `{}` | 适配器返回本地消息 ID，无服务端 ID | 定时投递标记为未确认，不能静默算作已读或自动重发 |
| HTTP 200 空响应 | 得到 `ChannelDeliveryUnknownError` | 可能已受理，保留未知状态 |
| `ret=-14` | 本次发送报错 | 核实登录状态，在本机提示恢复，不转发到其他账号 |

[五月的历史测试](2026-05-14-weixin-direct-delivery-without-context-token.md)曾采用无令牌发送，属于早期实现。它和本次假服务都不足以证明真实微信长期静默后可以稳定主动送达。

### 飞书私聊和群聊

[飞书发送消息规范](https://open.feishu.cn/document/server-docs/im-v1/message/create)支持应用机器人向可用范围内的用户或机器人有发言权的群发消息。建议保留最小可用的 `im:message:send_as_bot` 授权，已具备等效权限的接入无需重复申请。使用 `POST /open-apis/im/v1/messages`，带接收者类型、接收者 ID、消息类型和序列化正文。该方法是立即发送，不接受未来执行时间。无需申请用户日历权限才能做聊天提醒。

| 注入条件 | 观察结果 | 对设计的影响 |
| --- | --- | --- |
| 私聊发送两次、群聊一次，无旧消息 ID | 三次均走 `im.message.create`，接收者均为原 `chat_id` | 提醒能走现有独立发送分支 |
| 保留 `sourceMessageId` | 走 `im.message.reply` | 定时目标不能序列化整个原回复上下文 |
| 同一聊天相同文字两次 | 自动产生不同的 UUID | 提供定时投递专用的持久化幂等键，重试才能复用 |
| `code=0` 但缺少服务端消息 ID | 只得到本地后备 ID | 记录受理证据与不确定性，不推断已读 |

[现有适配器](../../src/channels/feishu/feishu-adapter.ts#L417-L465)已能主动新发。官方发送规范规定 `uuid` 最长 50 字符，相同值一小时内最多成功一次。同用户每秒 5 次，同群机器人共享每秒 5 次，仍需服从应用整体限制和错误回执。[更新原卡](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch)只适用于规定期限内的共享卡片。[本地操作卡绑定](../../src/channels/feishu/feishu-action-card.ts#L48-L75)目前只保留在内存，默认十分钟。长期提醒应另发到点卡，并以持久化操作引用处理重启后的按钮。

## 本轮验证与下一步

- `npm run build` 通过。现有协议、适配器、群权限、收件及并发相关的十个测试文件合计 **141 项通过，0 失败，0 跳过**。它们验证现有系统，本轮没有新增运行时代码。
- 用固定时间复核了三分钟、两个半小时、明早九点、每周二 15:00 和一次延后。纽约 2027 年 3 月 14 日 02:30 没有对应时刻，11 月 7 日 01:30 对应两个 UTC 时刻，用于未来夏令时用例。
- [离线交互预览](../../docs/prototypes/reminders.zh-CN.html)使用临时无界面浏览器验证。两渠道各六种示例，加微信明确拒收、回执不明和飞书取消，共 15 条路径。复核桌面与 390 像素宽手机排版。预览没有接入时间解析、真实任务存储或推送。
- 项目声明支持 Node.js 22 及以上。[Node.js SQLite 文档](https://nodejs.org/api/sqlite.html)显示内置模块从 22.5.0 加入，22.13.0 才取消实验开关。使用前必须探测并处理不可用情形。[定时器文档](https://nodejs.org/api/timers.html)也说明延迟存在范围和调度误差，不能只保持一个很长的内存等待。

### 真机验收矩阵

须由用户明确允许的测试账号执行。每次记录原计划时刻、实际调用时刻、平台受理状态、手机聊天是否出现、系统通知是否出现。记录标识只存脱敏值，不保存令牌或完整正文。

| 验证 | 条件 | 通过要求 |
| --- | --- | --- |
| 微信短时和隔夜 | 分别在三分钟、数小时和跨日后触发，各设一组期间无入站和一组中途收到正常消息的对照。观察实际每周二周期 | 独立统计平台受理与手机出现，不用保活消息改变条件。若失败，用户下一次回聊能看见遗漏或未确认记录 |
| 微信重启和换绑 | 创建后重启、创建后更换账号、撤销信任 | 原身份仍有效才可尝试。换绑、失效或误路由一律不发 |
| 飞书私聊与群 | 无旧回复 ID、退群、禁言、移除角色、撤回旧卡、跨重启点延后、重复点击 | 每次触发一条新消息。权限变化阻止发送，不向群泄露私人内容，重复操作只生效一次 |
| 运行异常 | 电脑休眠、网络超时、发出后崩溃、重复唤醒、确认前取消、模型检查失败 | 按设计补达或核实。无重复执行、无越权、无静默丢弃，前台编程任务不被提醒中断 |
