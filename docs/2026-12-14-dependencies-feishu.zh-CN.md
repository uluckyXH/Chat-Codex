# 依赖安全更新与飞书 SDK 适配计划

## v0.3.0 之后的主分支

- [飞书 Node SDK 1.79.0](https://github.com/larksuite/node-sdk/pull/245) 继续使用原有长连接、应用密钥、收消息和卡片回调。无需新增权限。明确标记 `sender.is_agent = true` 的发送者不触发对话、审批或媒体下载。用户 @ 智能体仍可正常提问，群管理命令不能通过 @ 智能体把它当作真人成员授权。
- 在原有消息 ID 去重基础上，只有 `sync_to_chat_info.related_message_id` 直接关联的两条事件才做同步副本判断。比较渠道会话、发件人、消息类型、原始内容、被回复消息和提及对象。先通过群开关与 @ 机器人检查，保留首条合格消息的真实 ID 用于回复。同文重发、不同群或不同成员不会仅凭内容合并。默认去重窗口十分钟，签名只在内存中保存。
- 飞书 SDK 和 Ink 共同使用 `ws@8.23.4`，覆盖 [CVE-2026-162250](https://github.com/advisories/GHSA-8862-65x6-997w) 和 [CVE-2026-162251](https://github.com/advisories/GHSA-25qv-j4h4-x525)。`npm pack` 核对本地 SDK 实际加载的版本，`npm run test:package` 从隔离安装的两个入口分别验证版本和安全下限。发布包随附 SDK，旧版全局安装需在新版发布后更新。

以下为之前两轮适配的历史基线。上游有部分时间戳晚于会话显示日期，判断依据为实际下载包、锁文件和审计返回内容。

## 历史基线

**安全更新与 SDK 升级已在源码实现。** 关联[渠道与交互计划](2026-12-14-channel-adaptation-plan.zh-CN.md)。以下原始审计和目标表保留升级前的基线。已发布的 `chat-codex@0.2.0` 不会随源码更新。

### A 批结果

`axios` 更新到 `1.22.0`。`es-toolkit` 首次锁定最低修复版 `1.53.1` 时，独立全局安装从 Ink 实际加载了 `1.54.0`。保留一致性断言并将锁文件对齐到 `1.54.0`。全量 871 项和安装包 10 组检查通过，从 SDK 与 Ink 分别解析到这两个目标版本。升级后两次 npm 审计均为零命中，OSV 核对 98 个版本也未命中。此结果只覆盖本次查询的已知公告。

### B 批结果

已在 A 批基础上升级 `@larksuiteoapi/node-sdk` 至 `1.78.0`。本批 909 项全量回归和 11 组安装包检查通过。新增的安装包检查从实际 SDK 发起模拟连接配置请求，飞书与 Lark 域名均通过。两次 npm 审计和 98 个依赖版本的 OSV 复查均无命中。真实租户的长连接、群权限和客户端呈现仍需单列验收。微信协议未升级。

## 更新目标

| 变更 | 当前实际版本 | 首轮目标 | 需要验证的行为 |
| --- | --- | --- | --- |
| 飞书 SDK → `axios` | 1.20.0 | [1.22.0](https://registry.npmjs.org/axios/1.22.0) | 同时覆盖两条公告。独立安装后从 SDK 入口解析实际加载版本 |
| Ink 7.0.3 → `es-toolkit` | 1.46.1 | [1.53.1](https://registry.npmjs.org/es-toolkit/1.53.1) | 从 Ink 入口解析实际加载版本。终端刷新、退出和窗口宽度变化正常 |
| `@larksuiteoapi/node-sdk` | [1.77.0](https://registry.npmjs.org/@larksuiteoapi/node-sdk/1.77.0) | [1.78.0](https://registry.npmjs.org/@larksuiteoapi/node-sdk/1.78.0) | 保留现有自建应用登录、消息收发、群权限和交互卡片 |

前两项是覆盖本次公告的**最低修复版本**。先单独验证安全更新，再更新 SDK。实测只替换 SDK 到 1.78.0、保留其余锁定版本，仍命中相同的三条公告。微信保留[稳定版 2.4.10](https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/2.4.10) 的协议上报，本轮没有微信插件升级、beta 迁移或鉴权改造。

## 公告及适用范围

| 公告 | 影响范围 | 首次修复 | 本项目排查 |
| --- | --- | --- | --- |
| [CVE-2026-139876](https://github.com/advisories/GHSA-6746-99mh-37fc) · 高危 | `axios` 1.7.6 起至 1.21.0 之前 | 1.21.0 | 涉及特定前置条件下的 fetch 适配器清理异常。当前飞书接入未发现显式指定该适配器 |
| [CVE-2026-144616](https://github.com/advisories/GHSA-26pv-57r2-4g6r) · 中危 | `axios` 1.x 低于 1.22.0 | 1.22.0 | 涉及特定浏览器请求地址配置。当前为 Node.js 进程，未发现相同的配置方式。只升到 1.21.0 仍在本条影响范围 |
| [CVE-2026-144776](https://github.com/advisories/GHSA-mc5p-3gj7-h877) · 高危 | `es-toolkit` 1.26.0 起至 1.53.1 之前 | 1.53.1 | 涉及 `compat/template`。当前 Ink 导入 `es-toolkit/compat` 的 `throttle`，本次未发现调用该模板函数 |

审计确认版本命中，尚无证据显示实际聊天流程已经触发这些问题。没有运行漏洞复现。上游两条高危公告的发布时间戳晚于会话日期 2026-12-14，表格记录的是查询接口实际返回的结果，不能据此推断它们在该日已公开。实施和发版前须再次查询。

### 检查依据

- [主项目锁文件](../npm-shrinkwrap.json)包含 99 个依赖版本，本机项目安装与其一致。全量与仅生产 [npm audit](https://docs.npmjs.com/cli/v11/commands/npm-audit/) 均汇总为 2 个高危间接依赖，展开为 2 条高危、1 条中危公告。[OSV 批量查询](https://google.github.io/osv.dev/post-v1-querybatch/)按相同包名和版本核对 99 项，命中相同三个 GHSA。
- [已发布的 0.2.0](https://registry.npmjs.org/chat-codex/0.2.0) tarball 已按 npm SHA-512 校验。包内 shrinkwrap 与仓库逐字节一致，SHA-256 为 `c06f75036195c87f248e738e5b46fae7c6d5e61066fdc8e1844d025d15670518`。包内核对的 52 个内置包版本无偏差。全局安装从飞书 SDK 实际解析到 `axios@1.20.0`，从 Ink 解析到 `es-toolkit@1.46.1`。
- 单独用 npm 公告接口和 OSV 查询 `axios@1.22.0`、`es-toolkit@1.53.1`，两者均未返回命中。这里仅核对了这两个版本，完整依赖树和运行兼容性要在实际升级后重测。
- 参照[上次依赖审计](../reports/tests/2026-12-13-dependency-audit.md)，保留 `follow-redirects`、`protobufjs` 和 `ws` 的既有安全更新。旧报告只代表当时的查询结果。

## A · 安全更新

1. 从[项目清单](../package.json)及 shrinkwrap 记录直接依赖、覆盖规则和实际解析路径。保留现有直接依赖集合、`qs` 覆盖和 `bundleDependencies`。检查发布包内外两棵依赖树。
2. 建议将现有 `overrides.axios` 的下限提高至 `^1.22.0`，并检查[打包前的飞书 SDK 清单修正](../scripts/patch-bundled-lark-sdk.mjs)仍与根覆盖一致。Ink 当前声明 `es-toolkit ^1.45.1`，已容纳目标版本，优先更新锁定项。确有重复版本再按依赖来源处理。审查每个版本、下载地址和完整性值的变动，避免无关升级。
3. 在干净副本重装，检查 `npm ls axios es-toolkit --all`、`npm audit --include=dev` 和 `npm audit --omit=dev`。用实际解析结果再次核对 OSV。每条公告都要在所有实际加载位置消失。若出现新公告，重新核实受影响范围后调整目标。
4. 补充[独立安装包测试](../scripts/test-release-package.mjs)。它已从 SDK 和 Axios 的入口解析下游包，尚未从 Ink 入口检查 `es-toolkit`。新增对两条依赖链的版本下限及与新锁文件一致性的断言，避免锁文件与发布包同时退回旧版本却仍通过。
5. 回归 TUI 启动、窄屏、连续刷新、退出清理，飞书文本、图片、文件、超时和重连。确认代码库的 Codex 协议分类基线单独修复后，再要求完整测试全绿。运行 `npm run test:package` 后从新 tarball 独立安装并复查。合并代码不会改变已经发布的 0.2.0 或现有全局安装。

## B · 飞书 SDK 1.78.0

### 已验证的兼容性

[官方 Node SDK](https://github.com/larksuite/node-sdk) 与 OpenClaw 飞书插件分开管理。[当前接入](../src/channels/feishu/feishu-adapter.ts) 使用 `appId` 和 `appSecret`。对照 npm 发行物，1.78.0 新增可选的 `oauthAudience` 和长连接 `tenantAccessTokenProvider`。后者与 `clientAssertionProvider` 互斥。现有配置无需迁移，不增加凭据或申请新权限。

使用两个真实 SDK 的 `WSClient` 配合虚拟参数和内存 HTTP 响应，单独调用连接配置发现逻辑，不启动 WebSocket。两版的 `EventDispatcher` 另用合成事件验证。

| 验证路径 | 1.77.0 | 1.78.0 |
| --- | --- | --- |
| 飞书与 Lark 的现有密钥登录 | 两个域名均请求 `/callback/ws/endpoint` | 相同路径，仍发送 `AppID`、`AppSecret`，未加 Bearer 头 |
| 可选令牌提供方 | 未启用 | 单独的模拟配置走 `/callback/ws/v2/endpoint`，不发送应用密钥。正式配置不启用 |
| 消息与表单 | 消息事件与 `value`、`name`、`form_name` 均分派成功 | 相同，三种回调均保留 `form_value` 和返回提示 |

[既有隔离对照](../reports/tests/2026-12-14-channel-compatibility.md#隔离测试结果)中，候选 SDK 的渠道专项 189 项与安装包 10 组检查通过。两版引入同一份新 Codex 参考源码后，均有一项协议清单检查失败。只在候选副本补分类后 867 项全通过。以上结果不包含 A 批安全更新，也没有覆盖真实登录、租户网络或手机渲染。

### 实施与回退

- 在 A 批通过后单独修改 SDK 声明和 shrinkwrap，复核打包内置 SDK 及其下游实际解析版本。保留普通密钥与飞书、Lark 两种域名，验证启动、断网恢复、重复事件去重和正常关闭。
- 在两个版本上重放私聊与群聊、卡片与文字回退、题组一次提交、审批乱序和重放。按[补查记录](../reports/tests/2026-12-14-chat-input-followup.md#飞书卡片与审批)验证「其他」必填、跳过、旧按钮、发送结果待核实。SDK 升级不能替代这些交互修复。
- 使用获准的测试账号做手机和桌面验收，确认群成员与管理员的权限、卡片更新、引用、图片和文件。未实测项单列。若 SDK 出现回归，只回退 SDK 变更，保留 A 批安全版本并重新核验。若安全更新出现兼容问题，暂停发版，改测其他已修复版本。
- 由维护者决定发布版本并执行 npm 发布。发布后再检查官方 tarball、实际安装和版本摘要，避免把 Git 主分支变化当成已安装版本的变化。
