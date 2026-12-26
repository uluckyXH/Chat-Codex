# 渠道兼容性与聊天交互核验记录

关联[微信、飞书与 Codex CLI 0.180 适配计划](../../docs/2026-12-14-channel-adaptation-plan.zh-CN.md)。Chat-Codex 基线 [`a885b5f`](https://github.com/uluckyXH/Chat-Codex/commit/a885b5f0fe06c554d867c2ff2669c9e9289b08bd)，Node.js 26.14.0，npm 11.21.3。文档日期按会话记录。外部服务的部分时间戳晚于会话日期，以下是实际读取的版本与提交，不按日期推断当日发布状态。

**以下为实施前记录。** 后续已更新协议清单和飞书 SDK，详见[分批修复与最终验证](2026-12-14-channel-implementation.md)。

## 八个交互场景

后续记录见[场景 9 至 36](2026-12-14-chat-input-followup.md)。[依赖安全更新和飞书 SDK 适配](../../docs/2026-12-14-dependencies-feishu.zh-CN.md)补充了实际 SDK 连接配置、表单回调与依赖审计的隔离对照。

前四项分别使用微信、飞书投递策略和模拟私聊，判断依据是实际绑定或交给模拟 Codex 的内容。纯文字路径不能代表所有手机都能发送同一条图文消息。卡片项使用飞书模拟传输，暂停问答另用真实 CLI 和本机回环模型验证。

| 编号 | 复现步骤 | 观察结果 |
| --- | --- | --- |
| 1 | 按固定时间倒序准备 12 个会话，发 `/sessions all 2`，再发 `/use 1` 和普通任务 | 浏览页的第 1 项是 `mock-codex-11`，任务进入 `mock-codex-1`。页脚引导先发 `/use`，但帮助同时提供按编号切换。已有的 `/resume` → `n` → `/use 1` 选择流程不受此问题影响 |
| 2 | `/model` 第 1 项为 `gpt-test`，第 2 项为 `gpt-next`。模拟第二次 list 时顺序反转，再发 `/model 1` | 设置实际变成 `gpt-next`。依赖两次调用之间列表变化，固定顺序时未观察到误选。此处测的是文本编号，飞书模型按钮传模型名 |
| 3 | 同一条入站消息带一张图和 `/new chat 解释这张图`。分别在有、无旧暂存图时执行 | 新会话收到「解释这张图」，缺少随本条消息附上的图片。旧暂存图按设计清除。下一条任务也没收到随附图 |
| 4 | `/new` 后单发图片，再发 `/compact`、`/resume`、`/cancel`、`/cancel` 和下一条普通消息 | 第一次提示再发一次即可清空暂存。第二次只退出切换菜单，仍提示有 1 个附件。下一条普通消息带上了该图 |
| 5 | 让本机 CLI 在计划模式触发 3 道暂停选择题，发 `2 1 3`，再发 `/a 2 1 3` | 纯数字收到要求使用 `/a1` 的提示，仍只有第一次模型请求。加 `/a` 后才发起第二次请求，回写内容包含预期的三个选项 |
| 6 | 可选问答有两道二选一题。分别输入 `1 2`、两行数字、`1，2`、`1、2`、`1, 2`、`１ ２` | 空格和换行能生成结构化回答。其余四种形式作为普通补充原样投递。对照输入 `1 3` 则明确提示第 2 题越界，未提交 |
| 7 | 飞书私聊收到审批卡后发 `/ok`，记录消息编辑次数，随后点击原卡同意按钮 | 没有发起卡片编辑。旧按钮返回「该审批已处理或不可用」，模拟 Codex 仍只收到一次批准。问题在卡片显示状态 |
| 8 | 微信连续单发三张图片，随后发一条说明 | 依次出现暂存 1、2、3 个附件的三条提示。说明触发一次任务，三张图均按顺序收到。这里可以减掉重复回执，尚无证据表明本场景已触发平台限流 |

复测入口为[聊天上下文](../../tests/integration/chat-context.test.ts)、[问答测试](../../tests/unit/pending-input.test.ts)、[模拟异步题组](../../tests/helpers/async-questions-codex.ts)、[飞书传输与卡片](../../tests/integration/feishu-quoted-input.test.ts)、[真实 CLI 回环脚本](../../scripts/test-codex-interop.mjs)。以上新增场景用临时脚本验证，后续回归见[实施记录](2026-12-14-channel-implementation.md)。

## 版本与渠道

- **微信**　[2.4.10](https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/2.4.10)、[3.0.0-beta-1](https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/3.0.0-beta-1) 和 [上游 ffc7ae16](https://github.com/Tencent/openclaw-weixin/tree/ffc7ae1686e84da944579af37f4fbef522183688) 的 `src/api/types.ts` SHA-256 均为 `9e321e1a79bd7ec385b8e2b9695f1d87507282ff33f9cfdafbe4e33aea5387ac`。`src/api/api.ts` 在稳定包和 beta 之间有变化，beta 与该主线相同。[更新记录](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/CHANGELOG.zh_CN.md)与[入站实现](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/src/messaging/inbound.ts)另有连续消息、附件恢复、空响应及上下文缓存差异。类型文件相同不足以证明端到端完全兼容。
- **飞书**　参考插件 [2026.7.16](https://registry.npmjs.org/@larksuite/openclaw-lark/2026.7.16) 和 [2026.8.5-beta.0](https://registry.npmjs.org/@larksuite/openclaw-lark/2026.8.5-beta.0) 均与前次记录一致。[参考仓库](https://github.com/larksuite/openclaw-lark/commit/dde0be3680d6fd5443cab426c8f4b3216266346a) 头部为 `dde0be36`。实际运行依赖见[清单](../../package.json)和[锁文件](../../npm-shrinkwrap.json)。
- **飞书 SDK**　对比 [1.77.0](https://registry.npmjs.org/@larksuiteoapi/node-sdk/1.77.0) 和 [1.78.0](https://registry.npmjs.org/@larksuiteoapi/node-sdk/1.78.0) 的 npm 发行物。直接依赖声明相同。与当前接入相关的增量为可选的 `oauthAudience` 及长连接 `tenantAccessTokenProvider`。后者启用时使用 `/callback/ws/v2/endpoint`，不能与 `clientAssertionProvider` 同时配置。[项目工厂](../../src/channels/feishu/feishu-adapter.ts) 仍传入 `appId` 和 `appSecret`，对应原连接入口。该判断来自代码对照，未登录真实租户。

## Codex 协议差异

本机安装的 CLI 为 [0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0)。本地参考仓库从 `640a5d9e` 快进 597 个提交至 [`f8cc658d`](https://github.com/openai/codex/commit/f8cc658d4616a071489aa0d2d67a04b57cb20412)。参考源码与执行中的 CLI 分开核验。[RPC 握手](../../src/codex/app-server/rpc-client.ts) 启用了实验 API，因此默认与实验导出都要比。

| 与仓库固定样本相比 | 客户端请求 | 服务端请求 | 通知 | 新增方法 |
| --- | --- | --- | --- | --- |
| `0.177.3-default` → `0.180.0` 默认 | 113 → 114 | 10 → 10 | 90 → 90 | `account/organizationMessages/dismiss` |
| `0.177.3-experimental` → `0.180.0` 实验 | 197 → 200 | 10 → 10 | 90 → 90 | 上述方法，另有 `accountSession/add` 和 `thread/images/read` |
| `main-640a5d9e` → `main-f8cc658d` | 113 → 114 | 10 → 10 | 90 → 91 | `account/organizationMessages/dismiss` 和 `model/list/changed` |

三组均未发现方法删除。当前十个服务端请求中，六项在[能力清单](../../src/codex/app-server/protocol-capabilities.ts)标为处理，包括命令、文件、权限、两类兼容审批和用户输入。MCP 征询、动态工具、登录令牌刷新和设备证明四项仍提示不支持。不能据此推断所有 CLI 功能均能在聊天里使用。

本轮审计脚本所覆盖的字段中，CLI 默认及实验导出增加 `ThreadResumeResponse.itemsRevision` 和 `agentMessage.fileEnvironment`。实验版 `thread/items/read` 增加 `deferImages`、`deferOutput`，返回项改用 `ThreadListEntry`。[历史读取](../../src/codex/app-server/thread-history.ts)目前按 turn 与 item 匹配完整内容，仍需覆盖延迟输出和缺失字段。主线生成图片形态另有 `savedPathUri` 和 `savedPathDisplay`，需区分本机可读文件和仅供展示的路径。

## 隔离测试结果

| 工作副本与命令 | 结果 |
| --- | --- |
| 当前仓库、SDK 1.77.0、新参考源码，`npm test` | 867 项中 866 通过、1 失败、0 跳过 |
| 隔离副本、只替换为 SDK 1.78.0、无本地参考，`npm test` | 866 通过、1 跳过。跳过的是可选本地协议检查 |
| 同一候选副本，复制新参考的 TypeScript schema 后，`npm test` | 866 通过、1 失败、0 跳过。与当前仓库相同 |
| 同一候选副本，另外只补齐四个方法分类，`npm test` | 867 通过、0 跳过。三组协议导出再逐项对照均无未分类的方法。此改动仅用于定位原因 |
| 候选 SDK 的微信与飞书专项 | 189 项全部通过，已包含在全量测试内 |
| 候选 SDK 的 `npm run test:package` | 10 组检查通过。隔离安装实际加载 SDK 1.78.0，190 个运行模块入包。模拟消息及 `value`、`name`、`form_name` 三种表单回调通过 |
| 本机 CLI 和回环模型，`node scripts/test-codex-interop.mjs` | 13 个场景通过。覆盖冷启动、恢复、上下文刷新、写锁交接、两种微信进度模式、暂停题以及六种可选问答。原脚本暂停题用 `/a`，表中纯数字为另做的检查 |

失败点是[本地参考协议清单测试](../../tests/unit/app-server-mappers.test.ts)。首个断言报告 `account/organizationMessages/dismiss`，逐方向对照还发现通知和实验方法缺项。独立分类试验把两个账号请求归入 `not_exposed`，图片读取和模型变更通知归入 `candidate`。测试没有被删除或放宽。当时主仓库仍需补齐清单，并按[固定样本测试](../../tests/unit/codex-protocol-contract.test.ts)保留无参考仓库时的检查能力。

### 如何复核协议

从项目根目录运行，生成物放在独立临时目录。每个对比命令在发现变化时返回非零状态，分别查看三份结果。

```sh
audit_dir="$(mktemp -d)"
mkdir -p "$audit_dir/home"
CODEX_HOME="$audit_dir/home" codex app-server generate-ts --out "$audit_dir/default"
CODEX_HOME="$audit_dir/home" codex app-server generate-ts --experimental --out "$audit_dir/experimental"
node scripts/audit-codex-protocol.mjs --schema "$audit_dir/default" --baseline tests/fixtures/codex-protocol/0.177.3-default.json
node scripts/audit-codex-protocol.mjs --schema "$audit_dir/experimental" --baseline tests/fixtures/codex-protocol/0.177.3-experimental.json
node scripts/audit-codex-protocol.mjs --schema references/openai-codex/codex-rs/app-server-protocol/schema/typescript --baseline tests/fixtures/codex-protocol/main-640a5d9e.json
```

**范围限制**　未向真实微信、飞书或在线模型发送测试消息。真实卡片渲染、长连接断网恢复、平台回执和账号限流仍需真机验证。未升级仓库依赖，未发布 npm。
