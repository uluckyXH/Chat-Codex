# 崩溃后可查的本机运行日志

2026-12-12 · 原设计与验收依据，实际范围见[实施进度](2026-12-12-adaptation-plan.zh-CN.md#实施进度) · [开发计划](2026-12-12-adaptation-plan.zh-CN.md) · [首条回复](2026-12-12-first-reply-design.zh-CN.md)

## 出问题时怎么查

服务默认将诊断日志写进 **`~/.chat-codex/logs/`**。重新打开终端，无需连接微信、飞书或启动 Codex，即可使用以下本机命令。

| 命令 | 用途 |
| --- | --- |
| `chat-codex logs --path` | 查看实际目录和文件日志是否可用 |
| `chat-codex logs --last` | 查看最近一次服务运行的版本、退出原因、最后成功阶段及最近错误 |
| `chat-codex logs --trace c0de89a012` | 按聊天提示的短编号追踪单条消息，从入站一直查到渠道回执 |
| `chat-codex logs --tail 100` | 按时间查看最近 100 条脱敏记录，跨轮转文件读取 |

示例为合成记录。聊天提示用短编号，本机保留完整随机标识。短编号冲突时列出时间和运行号供选择，不拼接不同任务。

```text
运行 8f12  Chat-Codex 0.1.7  Codex 0.177.3  app-server
c0de89a012  微信  收到消息 → 握手 82 ms → 恢复会话 210 ms
c0de89a012  Codex 已完成 → 微信投递结果未知（HTTP 200，响应为空）
上次服务没有正常结束记录。最后写入阶段为 delivery.unknown。
```

这里能判断任务已完成、消息是否送达仍待核实。没有结束记录时，不能仅凭最后一行推断崩溃原因。聊天内 `/debug` 只返回本会话状态与定位编号，不能远程读取磁盘日志。

## 接入位置

当前 `src/logging/logger.ts` 负责控制台输出，`src/cli/tui/runtime-log.tsx` 保存运行期面板数据。两处主要按顶层键脱敏。入站正文、命令和引用可进入 transcript，直接复制到文件会留下用户内容。现有 `getTransportDiagnostic()` 只保存最近的传输诊断，且可能包含原始 stderr。

| 模块 | 实施内容 |
| --- | --- |
| `src/runtime/user-data-dir.ts`、新增 `logging/log-paths.ts` | 复用 `defaultChatCodexHomeDir()`。新增 `CHAT_CODEX_LOG_DIR` 单独覆盖，相对路径按启动目录解析。`CHAT_CODEX_STATE_DIR` 仍只影响状态 |
| `src/cli.ts`、`src/cli/serve.ts` | 先分流只读日志命令。服务启动在配置读取、TUI 和创建 adapter 之前打开日志，捕捉顶层 `main().catch`。入口静态依赖提前报错的情况用轻量引导模块和动态加载覆盖 |
| `src/cli/serve/bridge-runtime.ts`、`src/logging/` | 向 TUI/控制台与文件分别分发事件。文件端使用有类型的事件和白名单序列化，不直接接收 transcript，不改写全局 console |
| `rpc-client.ts`、`app-server-codex-adapter.ts`、`bridge/`、两端 adapter | 在真实发生处记录阶段、错误分类和数值，按调用上下文显式传递 trace。后台 Goal 单独建 trace，禁止用全局“当前聊天”关联 |
| 新增 `cli/logs.ts`、运行面板 | 本机只读筛选、目录提示、上次异常摘要、日志降级告警。查看日志不创建服务运行记录，不获取渠道运行锁 |

## 文件与退出语义

运行期文件为 UTF-8 JSONL，单事件一行，按 `runtime-YYYYMMDD-<runId>-<part>.jsonl` 命名。致命退出另写同运行号的 `crash-<runId>.jsonl`。时间存 UTC ISO，按本地时区显示，用单调时钟计算耗时。

1. 每次启动生成随机 `runId`。先写 `runtime.start`，正常退出依次记录停止原因、渠道和 Codex 收尾、`runtime.stop`。区分用户在配置界面退出、启动失败和已进入服务。多实例按运行号隔离，识别仍在运行的进程后才能提示上次异常。
2. 正常事件进有界队列，初值 512 条或 1 MiB，先到为准。每 250 ms 或 32 条顺序写入。满载优先丢调试和重复进度，恢复后写丢弃计数。启动、关键投递结果、退出等低频关键记录优先写入，避免部分行交错。正常停止合并现有 SIGINT、SIGTERM 和 TUI 退出路径，限时 2 秒排空，不重复注册监听。
3. Codex 子进程退出、管道断开、请求超时属于 `codex.*` 故障，记录代次、方法、退出码、信号、受影响请求数和恢复结果。Bridge 仍可运行。启动异常通过顶层 catch 写入安全错误概要并保留非零退出码。
4. 用 [Node 的 uncaughtExceptionMonitor](https://nodejs.org/docs/latest-v22.x/api/process.html#event-uncaughtexceptionmonitor) 记录未捕获异常及其 origin。致命路径只做一次尽力同步写入，内容含错误类别、白名单栈帧和最后若干已脱敏阶段，限制 16 KiB。保留默认退出行为，不安装吞异常的处理器。按默认策略转成未捕获异常的 Promise 拒绝也走此路径。明确捕获异步处理器的普通失败。
5. 强杀、原生崩溃、断电、磁盘满可能来不及写最后几行。读者跳过破损尾行，显示“未记录正常结束”和最后完整阶段。只有存在明确异常事件才展示对应原因。进程启动前的加载错误仍可能仅见于终端。

## 能记录哪些数据

公共字段为 `schemaVersion`、`ts`、`level`、`event`、`runId`、`seq`、可选 `traceId`。阶段事件按下表添加字段，未登记的字段默认丢弃。

| 事件组 | 可落盘内容 |
| --- | --- |
| `runtime.start / ready / stop / fatal` | Bridge、Node、CLI 版本，平台、架构、适配模式、退出原因、异常类型、清洗过的模块名和行列号 |
| `inbound / route / queue` | 渠道类型、运行内匿名 route、是否首条、输入字节数、附件数量、排队时间 |
| `codex.spawn / initialize / resume / turn / transport` | 进程代次、协议方法、阶段耗时、是否写入、匿名 session/turn、错误码、结果状态、是否重试 |
| `interaction.open / delivered / submit / resolved / expired` | 问题类型、题数、各题选项数、阻塞标记、展示方式、校验结果。不存题目和答案 |
| `delivery.attempt / accepted / rejected / unknown` | 用途、字节数、段号、尝试号、HTTP 状态、业务数字码、匿名回执、耗时、上下文是否换新 |

```json
{"schemaVersion":1,"ts":"2026-12-12T12:00:00.000Z","level":"warn","event":"delivery.unknown","runId":"8f12","seq":31,"traceId":"c0de89a012","channel":"weixin","purpose":"final","httpStatus":200,"reason":"empty_body","attempt":1,"bytes":276}
```

- route、账号、操作者、会话和平台消息 ID 使用运行期随机密钥做 HMAC 后截取摘要，密钥仅在内存。不同运行之间用随机诊断编号关联，避免从日志还原聊天对象。
- 不写 token、cookie、App Secret、PIN、配对码、二维码、表单、审批命令、stdin、提示词、答复、附件名及路径、请求或响应体、原始错误字符串、stderr、完整栈或 URL 查询串。错误按已知类别映射，未知只记类型与代码。调试级别遵循同一规则。
- 过滤先于排队和崩溃环形缓冲。未受信任的键、换行、超长值、嵌套 `cause`、数组、循环对象和 BigInt 不能绕过白名单或让记录器抛出业务异常。诊断日志与结果补发存储完全分离。

## 轮转与验证

初始建议单文件 **10 MiB**，保留 **7 天**，总量 **100 MiB**，过期或超预算先清理最旧的已关闭文件。仅操作自身命名的普通文件，跳过链接、活跃文件和其他应用文件。Unix 新目录 `0700`、新文件 `0600`，Windows 沿用用户目录 ACL 并实测。写失败降级为已有 TUI/控制台，限频提示一次并退避探测，绝不改写到当前仓库。

开发顺序为路径与安全序列化、文件写入和查询、启动与退出、链路埋点。先用临时目录和子进程验证以下结果。

- 正常退出、SIGINT/SIGTERM、未捕获异常、Promise 拒绝、SIGKILL、只杀 Codex 各跑一次。核实退出码、最后阶段及重开后的提示。
- 两个渠道并发、连续两次运行，短编号冲突和旧日志残缺均不能串线。只读查询在无 CLI、无登录态时可用。
- 注入嵌套凭证、真实格式的假配对码、文件路径和聊天文本，扫描所有运行、轮转及崩溃文件，原值命中为零。
- 缩小阈值测试轮转、清理、队列溢出、磁盘满和权限不足，正常回复不因日志失败丢失。持续高频进度下记录丢弃数和延迟。
