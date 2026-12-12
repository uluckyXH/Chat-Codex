# 2026-12-12 新版适配基线与复现记录

对应[开发计划](../../docs/2026-12-12-adaptation-plan.zh-CN.md)。项目起点 `34a57b0`，Chat-Codex 0.1.7，macOS，Node.js 26.14.0，npm 11.21.3。自动化试验使用临时目录和合成数据。另按用户给出的会话只读核对一次水果提问。未修改该会话，未向微信或飞书发送消息。

## 结果摘要

| 项目 | 本轮结果 | 解释 |
| --- | --- | --- |
| 更新 Codex 参考 | `bb64b894` → `640a5d9e`，HEAD 与本次 origin/main 一致，工作区干净 | 仅更新参考仓库。本机 CLI 已为 0.177.3 |
| 更新飞书参考 | `dde0be36` 与 origin/main 一致，无新提交 | npm 稳定包和 Git 仓库内版本分开判断 |
| npm 包完整性 | 5 个 tarball 均匹配 npm SHA-512 | [版本、路径和 SHA-256](../../references/README.md) |
| 原实现与新参考 | 编译通过，742 项中 741 通过、1 失败。没有参考 clone 的隔离副本为 741 通过、1 跳过 | 本地协议清单断言首先列出 5 个未分类客户端方法，不能把跳过计为通过 |
| 更新静态分类之后 | 项目根目录 `npm test`，**742/742 通过**，0 跳过 | 只补协议清单，未修改断言，未开启任何新方法或改变聊天行为 |
| 本机 CLI 冷启动 | 8/8 通过握手并返回 `thread/list` | 仅测新目录、只读列表，不能据此排除真实账号的首轮故障 |
| 实装 CLI + 本机模拟模型 | 新建首轮、重启恢复首轮、三题 RPC、三题异步事件均能到达 adapter | 复现异步重复排版和阻塞首屏单题。非在线模型或真实渠道验收 |
| 飞书 SDK 1.77.0 | 隔离编译通过，飞书定向 94/94 通过。两版 SDK 各 4 个合成分派样本通过 | 未更新正式依赖，未测试真实租户、正式安装包或网络重连 |

## 协议核验

可在项目根目录重新导出。下列比较用 10 月历史快照，预期有差异时脚本退出码为 1。不要用 `--write` 覆盖历史基线。

```bash
codex --version
git -C references/openai-codex log -1 --format='%H %cI %s'
git -C references/openai-codex rev-parse origin/main
audit_dir="$(mktemp -d)"
mkdir -p "$audit_dir/home"
CODEX_HOME="$audit_dir/home" codex app-server generate-ts --out "$audit_dir/default"
CODEX_HOME="$audit_dir/home" codex app-server generate-ts --experimental --out "$audit_dir/experimental"
node scripts/audit-codex-protocol.mjs --schema "$audit_dir/default" --baseline tests/fixtures/codex-protocol/0.162.1-default.json
node scripts/audit-codex-protocol.mjs --schema "$audit_dir/experimental" --baseline tests/fixtures/codex-protocol/0.162.1-experimental.json
node scripts/audit-codex-protocol.mjs --schema references/openai-codex/codex-rs/app-server-protocol/schema/typescript --baseline tests/fixtures/codex-protocol/main-bb64b894.json
```

旧脚本的选定文件摘要如下，只用于本次快照溯源。采集日期以本报告为准，脚本当时写死 `2026-10-15`。

| 来源 | sourceDigest (SHA-256) | 相对旧快照的实测变化 |
| --- | --- | --- |
| 0.177.3 默认 | `147b636bd7a53b304d94a398ce10595f29d3fba3444ed8a0dcbbcf26f3480c08` | 增 5 客户端请求、4 通知，脚本报 2 处契约变化 |
| 0.177.3 实验 | `a313f4d8d3a6233a59c1704d2e27636217c64f1a53b6a0ccca1bf0e6213181dc` | 增 24 客户端请求、4 通知，移除 `currentTime/read`，脚本报 5 处契约变化 |
| main 640a5d9e 默认 | `974f0ff7249273542afdf8bdf620e0494490663ec51be5d7424f8c40b8ce1ea5` | 增 5 客户端请求、3 通知，脚本报 3 处契约变化 |

另用 TypeScript TypeChecker 解析各自的 `v2/ThreadItem.ts`，三组都得到一个带 `moderation / delivery / questions` 的 agentMessage，以及分别含 `fileId`、`result` 的两个 imageGeneration 分支。旧脚本均提取成 null。故“字段已删除”这个推断不成立。脚本修复和新字段快照仍在[协议检查计划](../../docs/2026-12-12-codex-protocol-design.zh-CN.md)中。

以“方向 + 方法”检查 [协议清单](../../src/codex/app-server/protocol-capabilities.ts)，原缺 24 个客户端方法、3 个通知。`thread/readState/changed` 已覆盖。补入 7 个候选、17 个不向聊天暴露的方法、3 个可忽略通知后，默认 213、实验 297、main 默认 213 个方向与方法组合全部能查到唯一分类。分类覆盖和接口已实现分别验收。

## 首条回复实验

### 实装 CLI

每次使用独立空 CODEX_HOME，经当前 `AppServerRpcClient` 并发调用两次 `start()`，握手后读一页 `thread/list`，最后 `stop()`。八次初始化耗时依次为 87、79、78、82、74、77、80、82 ms。结果均为已握手，返回数组，无 transport fatal。样本量和配置条件仅支持描述本次运行。

另在临时目录启动只监听 `127.0.0.1` 的模拟 Responses 服务，清空继承凭证，指定测试 provider、`wire_api=responses`、禁用 WebSocket 和模型重试。用真实 `AppServerCodexAdapter` 及只读沙箱，按[上游事件样例](https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/core/tests/common/responses.rs#L870-L931)发 `response.created → response.output_item.done → response.completed`。首次 `thread/start` 与重启后的 `thread/resume` 各执行一个 turn，各一次模型请求。都收到正常终态。每次 adapter 产生两次相同的 `assistant.completed`，分别来自 item 和 turn 完成，前台以草稿覆盖，不能由此认定手机重复收到最终答案。

### 故障注入

| 场景 | 操作 | 当前结果 |
| --- | --- | --- |
| 拒绝初始化 | 假 stdio 子进程收到 initialize 返回 RPC error，保持管道打开。等第一次失败再 start | 两次得到同一个失败 Promise，子进程只收到一次 initialize，没有 transport 诊断 |
| 初始化超时 | 假进程收到 initialize 不响应，测试单独把超时设为 500 ms，仍保持进程存活 | 第二次 start 立即复用失败，只有一次请求。正常对照写出 initialize、initialized 各一次 |
| 早到事件 | 已知 session，依次喂入 turn/started、带 final_answer 的 item/completed、turn/completed，随后才 registerTurn | 后台已完成，前台无事件，控制器仍有活动队列。对照组先 registerTurn，前台正常关闭 |
| 题目投递明确失败 | 给 `BridgeDelivery` 注入抛错的 `sendText`，启动阻塞题 | 已发送 0 条，有 warning，`pending.has(route)` 仍为 true |
| 微信空响应 | 用假 fetch 返回 HTTP 200，依次给空串、空白、合法成功 JSON、ret=-2 | 空串返回空对象，空白抛 SyntaxError，成功 JSON 正常，业务拒绝抛错 |

上表说明风险路径可重现。现场是否与握手、前后台竞态、账号配置或渠道发送有关，须等真实故障的阶段记录，不能按本地注入结果直接定因。

## 现场样本与本地重放

### 水果单题

用户提供的会话中，`request_user_input_async` 只有一次提问，`questions.length=1`，`options.length=3`。三个原始标签已经分别带有 `1、`、`2、`、`3、`。同一个完成事件标有 `phase=final_answer`、`delivery=async`，正文是题干和三行项目符号，另带结构化 questions。工具立即返回的 `accepted=true` 发生在用户作答之前，不能当成用户已选中某项的证据。随后该轮收到 `input_text`，内容仅为数字 `3`，没有结构化答题对象。

将该形态送入 `AssistantMessages.complete` 和 `formatAssistantMessage`，单次格式化输出两遍题干，三个标签各两次，第二份再叠加三个数字前缀。无需网络重发就能复现。现有 `bridge-route-queue.test.ts` 的异步问题样例正文为空，未覆盖这种组合。新增测试应断言已编号、无编号、文字题、保留前言以及混合题数，详见[问答设计](../../docs/2026-12-12-question-flow-design.zh-CN.md)。

**同时记录的体验问题**是首屏没有 Chat-Codex 引导，用户无法直接判断这条消息是选填、正在等待回答，还是要求授权。修复验收应观察一个明确的消息类型提示、一个题干、三项单层编号，以及与当前能力一致的回答方式。文字和卡片对照见[引导规则](../../docs/2026-12-12-question-flow-design.zh-CN.md#消息类型与操作引导)。此项为待开发验收目标。

### 三道题、每题三个选项

- **RPC 路径。** 以 plan mode 注入 `request_user_input` 调用，载荷有 3 个不同 ID，每题原始选项数均为 3。真实 CLI 发出 `input.requested`，回写三个标签后收到 `input.resolved`，模拟服务收到后续请求，turn 完成。
- **现有文字路径。** 同构样本走 `BridgePendingInputManager`，首条仅有第 1 题的 3 个标签。`/a1 2 3` 被识别为多选，随后依次回复 `/a3`、`/a2`、`/a1` 能依原题键一次提交。问题在首屏展示和交互成本，未发现三题本身被协议丢弃。
- **助手异步路径。** 在本机目录选择 `gpt-6.3-astra` 以启用相应工具声明，仍仅请求本机模拟服务。按该目录声明发送无命名空间的 `request_user_input_async`。收到 `phase=final_answer`、`delivery=async` 及 3×3 数组，正文已含三题九项。现有 `formatAssistantMessage` 再次追加编号数组，每题出现两遍。提前强制使用 `message_user` 命名空间的对照请求返回 unsupported call，说明需要匹配模型目录。桥接层只消费 app-server 发出的事件。
- **审批和显示边界。** 向 mapper 注入 `kind=humanCommand` 且无决定集，现状含 `approve-session`。真实连接还未声明该能力。合成 `display.mode=hide` 记录在当前 `AssistantMessages.finalText()` 中仍可取回测试标记。上述均为纯映射测试，不涉及真实授权或投递。

## 渠道核验

### 微信请求超时与停止

在本次编译产物中向 `WeixinApiClient` 注入模拟 fetch。响应头和 `text()` 均监听传入的 AbortSignal。没有请求真实微信接口。以下毫秒数为单次观测，验收以是否触发取消为准。

| 场景 | 输入 | 旧实现观测 |
| --- | --- | --- |
| 响应头迟到 | `sendMessage` 超时 20 ms，延迟 110 ms 才返回响应头 | 约 23 ms 收到 AbortError，符合预期 |
| 正文迟到 | 同样超时 20 ms，立即返回响应头，延迟 110 ms 才读完正文 | 约 112 ms 仍返回成功，取消信号未触发 |
| 读正文时停止 | `getUpdates` 设 250 ms 超时，开始读正文时主动中止外部信号 | 约 115 ms 仍返回成功，内部信号未触发 |

原因可定位到 `fetchWithTimeout` 在调用者读取正文前就执行 finally 并移除定时器和取消监听。此缺口可能拖延发送或退出，尚无证据表明它导致了用户现场的首条回复故障。建议与[微信 W1](../../docs/2026-12-12-weixin-design.zh-CN.md)一起修复。

### 参考插件与 SDK

微信稳定版与 beta 的 `src/api/types.ts` 无差异。对照两包的 `CHANGELOG.zh_CN.md`、`src/api/api.ts` 及本地投递实现，见[微信设计](../../docs/2026-12-12-weixin-design.zh-CN.md)。飞书插件的 `src/` 差异集中在两个事件和问答文件，涉及回调仅保留表单名的情况。

飞书候选测试在临时源码副本内单独放置已校验的 `@larksuiteoapi/node-sdk@1.77.0`，确认 Node 解析到该副本，其他依赖沿用仓库安装树。执行 `tsc -p tsconfig.json` 和 `node --test dist/tests/unit/feishu*.test.js dist/tests/integration/feishu*.test.js`。94 项通过。另分别加载 1.71.1 和 1.77.0 的真实 EventDispatcher，用合成的长连接事件验证 1 条入站、3 条只带 value、name 或 form_name 的表单回调。两版均将输入交给注册的测试处理器并保留返回的 toast。此测试不覆盖签名、WebSocket 收包、原生客户端渲染或本项目待新增的问答控制器。

**未执行**在线模型、真实微信及飞书租户联调、Windows 实机、候选 SDK 独立发布包安装、日志崩溃及恢复功能验收。这些项目已列在[开发计划](../../docs/2026-12-12-adaptation-plan.zh-CN.md)中。
