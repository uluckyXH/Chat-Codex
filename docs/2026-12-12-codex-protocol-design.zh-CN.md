# Codex CLI 0.177.3 协议与交互设计

2026-12-12 · 原设计与验收依据，实际范围见[实施进度](2026-12-12-adaptation-plan.zh-CN.md#实施进度) · [开发计划](2026-12-12-adaptation-plan.zh-CN.md) · [核对方法与样本](../reports/tests/2026-12-12-adaptation-baseline.md)

## 适配基线

运行时以本机 [0.177.3](https://github.com/openai/codex/releases/tag/rust-v0.177.3) 的 `codex app-server generate-ts` 两次导出为准。当前 `AppServerRpcClient` 声明 `experimentalApi: true`，只核对默认导出会漏掉 84 个客户端方法。另用 [main 640a5d9e 的协议目录](https://github.com/openai/codex/tree/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/app-server-protocol/schema/typescript) 发现下一版差异。

| 对比组 | 客户端请求 | 服务端请求 | 服务端通知 |
| --- | --- | --- | --- |
| 0.162.1 → 0.177.3 默认 | 108 → 113 | 10 → 10 | 86 → 90 |
| 0.162.1 → 0.177.3 实验 | 173 → 197 | 11 → 10 | 86 → 90 |
| main bb64b894 → 640a5d9e 默认 | 108 → 113 | 10 → 10 | 87 → 90 |

这次三题体验的直接问题在事件解释与展示。稳定版的 `ToolRequestUserInputParams` 仍有 `isBlocking` 与 `questions[]`，`agentMessage` 也可以携带 `questions`。新增方法数量本身不能说明提问已适配。

## 先修协议检查

1. `scripts/audit-codex-protocol.mjs` 仅在顶层联合类型查找 item。新版 `ThreadItem` 形如 `公共时间字段 & (变体一 | 变体二 | …)`，线上对象仍是扁平结构。旧脚本把 `agentMessage` 读成 `null`，`imageGeneration` 旧快照已是 `null`，无法发现它再次漏读。按 TypeScript AST 解开括号、交叉、联合和引用，保留公共字段及 `ImageGenerationItem` 的 `fileId | result` 两个分支。必选类型缺失要报错，不能写空基线。
2. 把写死的 `capturedAt` 改为显式采集日或实际 UTC 日期。保留旧快照，新增 0.177.3 默认、实验及 main 固定快照。扩充 `InitializeCapabilities`、`CommandExecutionApprovalKind`、两种问题、选项、响应、`ThreadItemEntry`、`AgentMessageModeration`、`UserInput` 和 `TurnStartParams` 的字段检查。默认与实验各有明确必选项。
3. [协议清单](../src/codex/app-server/protocol-capabilities.ts)已补齐 24 个请求与 3 个通知的静态分类，现有 742 项测试通过。后续让测试一次列出所有未分类项，并验证新增字段在 adapter 中的实际行为。无参考目录时同样跑固定样本。实际协议状态仍依赖握手与行为验证，完成后再更新 `compatibility.ts` 的 `schemaBaseline`。

### 新增方法逐项归类

下表覆盖实验导出新增的 24 个客户端请求，包含默认新增的 5 个。候选表示有对应产品场景，默认不主动调用。

| 方法 | 分类与理由 |
| --- | --- |
| `modelProvider/list`、`thread/metadata/list` | 候选。用于只读模型来源、会话目录。继续优先使用 `model/list` 和分页 `thread/list` |
| `thread/items/read` | 候选。历史项标有 `outputDeferred` 且确需完整输出时，按原 thread、turn、itemIds 有界补读 |
| `thread/prepareApprovedPlan` | 候选。只能在用户明确选择新会话执行计划后考虑，返回 prompt 仍需后续发起任务 |
| `thread/search/stream`、`thread/search/stream/cancel`、`thread/search/cancel` | 候选。未来会话搜索按 requestId 聚合，临时数据不得投递为聊天结果 |
| `account/securitySetup/read`、`account/gcp/setup`、`account/voiceSettings/read`、`account/voiceSettings/write`、`accountSession/list`、`accountSession/switch` | 不向聊天暴露本机账号和安全设置 |
| `modelProvider/config/write`、`modelProvider/default/set`、`feedback/save`、`fs/createUniqueDirectory` | 不从聊天直接改全局配置、保存诊断或执行任意文件操作 |
| `thread/environment/attach`、`thread/guardianReview`、`thread/memory/read`、`thread/readState/update`、`thread/realtime/list`、`thread/sample`、`thread/sample/cancel` | 本阶段不开放。环境切换、独立审查、记忆、已读状态、实时会话与采样均有独立语义 |

通知 `thread/readState/changed` 已在旧清单中。其余 `thread/section/changed`、`thread/sample/textDelta`、`thread/search/partial` 先归入可忽略通知，不能创建后台 turn 或充当正文。未来启用对应请求再按连接和 requestId 消费。实验服务端请求 `currentTime/read` 已移除，保留旧客户端应答分支与测试。

## 从协议到聊天

| 输入 | Bridge 的处理 | 验收重点 |
| --- | --- | --- |
| `item/tool/requestUserInput` | 阻塞和可选两类 RPC 共用题组，按原 RPC id 提交一次 | 三题、无选项、其他、说明、跳过、可选并发、远端关闭 |
| `agentMessage.questions` | 有 item 身份的异步提问，整组显示，明确答题时用结构化文字输入 | 去掉重复镜像正文，保持原下标，可边工作边答 |
| `delivery=async` 无题、`partial_answer` | 及时展示完整 item，保留独立消息身份 | 不丢失阻塞说明，不当最终回复补发 |
| `commentary`、`final_answer`、无 phase | 先检查显示策略和问题，再按阶段路由。旁白保留原偏好，最终答案在正常终态发送 | delta、完成、历史补投不重复。阶段缺失沿用旧兼容行为 |
| `plan`、`turn/plan/updated` | 区分计划正文与步骤进度。计划模式完成后可选“按计划执行”“修改计划”“保留计划” | 在当前会话执行复用 `/code <要求>`，明确提交后才切模式。修改复用 `/plan`，保留只关闭操作 |
| `sleep`、`subAgentActivity`、`functionCallOutput` | 仅做按需进度或本机状态，等待允许 `/stop`。工具结果不自动外发 | 无伪最终答案，无后台子任务串线 |
| 图片、文件、音频 | 保留 `localImage` 与受控文件路径。生成图仍检查失败状态、`savedPath` 和发送授权，`fileId` 不能当成本地文件。新 `audio/localAudio` 需模型和渠道双向确认后开放 | 未支持格式明确提示，不能把二进制或编码结果当文本 |
| `turn/completed`、`error.willRetry`、路由重连 | 运行、重试、失败、中断和投递结果各自记录 | 见[首条回复](2026-12-12-first-reply-design.zh-CN.md)。进度静默不压制交互或失败 |

显示规则要先于发送、缓存及历史恢复。0.177.3 的 `agentMessage.moderation.display` 可以为 `show`、`hide`、`block`。缺省且没有限制信号时兼容旧版。明确隐藏、阻止、已标记但展示状态不明或遇到未知显示版本时，禁止从 delta、原文、问题、附件指令、历史或补发路径泄出内容。按允许的替代信息显示，缺少可支持的替代时只提示在本机查看。受限 item 清空此前的临时草稿。不要把 `turn/moderationMetadata` 的任意 JSON 透传给用户。

## 审批和其他请求

**人工确认必须是一次新决定。** 当前握手没有声明 `requiredHumanApproval`，现有 mapper 又将非 `writeStdin` 的请求归成普通命令。若直接打开能力，缺失决定列表时可能出现“本会话通过”。[官方枚举](https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/app-server-protocol/src/protocol/v2/item.rs#L1675-L1687)与[初始化声明](https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/app-server-protocol/src/protocol/v1.rs#L47-L50)要求单独处理。

1. 扩充 `ApprovalKind` 与 `approval-policy.ts`。对 `humanCommand` 取服务端决定与 `accept / decline / cancel` 的交集。缺省最多这三种，显式空集不得补默认值。不可用 `/P`、规则修订、自动审批或历史答案。未知 kind 安全拒绝。普通命令、文件、权限、旧审批和终端输入各沿用自身限制。
2. 请求键区分连接代次、原始 JSON-RPC ID 类型和值，`approvalId` 与 `itemId` 分开保存。重投只重建未解决提示，不重复授权。无法定位 thread、子线程归属或实际操作者时不投到最近聊天。私聊和群聊用相同策略校验两次，分别在接收操作和回写前执行。
3. 在两端都可完成一次性人工确认、取消、失效和重投验收后，才在符合条件的 app-server 连接声明 `requiredHumanApproval`。连接级能力覆盖所有共享它的 route。回退时重建连接并撤销旧按钮。已知自动审查成功提示仍仅本地记录，需人处理及失败信息可见。
4. `mcpServer/elicitation/request` 的 `form`、`openai/form`、URL、身份验证等与 Codex 普通提问分别建模。先保留安全取消，敏感表单、验证挑战和凭证仅提示在本机处理。后续只对明确配置的非敏感表单开放字段校验、确认、拒绝和取消。动态工具、token 刷新及 attestation 未实现时返回明确协议结果，不能当答题接受。

## 会话、模型和兼容

- `Turn.clientTurnId` 可为空。当前 `TurnStartParams` 有 `clientUserMessageId`，不能假定两者相等，更不能把它当成幂等保证。归属以服务端真实 ID 为准。
- `ThreadSettings.environments` 区分不可见、空列表、一个或多个环境。仅展示服务端生效状态，不在恢复时用空数组覆盖。保留 `excludeTurns` 和分页，main 默认新增的 `ThreadResumeResponse.itemsRevision` 做可选兼容，不要求稳定 CLI 一定返回。
- 继续按 `model/list` 提供的推理强度、服务档位和可见性渲染。保留未知合法档位，不硬编码最新模型，不用弃用的 `multiAgentMode` 推断主动多代理能力。服务端改路由时展示实际模型。权限和沙箱组合以生效设置为准。
- `exec --json` 保持独立的降级能力说明。无双向 RPC 时不给可提交的审批、表单或问题按钮。协议故障不能触发自动执行第二次。

计划测试覆盖默认和实验快照、真实握手、乱序事件、受限条目的历史恢复、`humanCommand` 决定集与重复请求、计划操作的权限和过期。题组回写样例在[问答设计](2026-12-12-question-flow-design.zh-CN.md)。真实 CLI 支持程度按每项实际测试记录，不能从方法清单直接推导。
