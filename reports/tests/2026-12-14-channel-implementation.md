# 渠道与交互改动验证

[实施计划](../../docs/2026-12-14-channel-adaptation-plan.zh-CN.md) · [场景 1 至 8](2026-12-14-channel-compatibility.md#八个交互场景) · [场景 9 至 36](2026-12-14-chat-input-followup.md) · [依赖审计与 SDK 升级](../../docs/2026-12-14-dependencies-feishu.zh-CN.md)

**验证对象**　主分支从 `debcebc` 到 [`062f0e1`](https://github.com/uluckyXH/Chat-Codex/commit/062f0e181e79540954650730b3e1f1a1fbf60ee6) 的运行代码，Node.js 26.14.0、npm 11.21.3、本机 Codex CLI 0.180.0。仓库仍保留版本号 `0.2.0`。本轮没有发布 npm，已安装的旧版本不会随 Git 推送改变。

## 分批记录

每批通过相应的测试后单独提交和推送。不同批次会重复跑同一测试，下列数字不能相加。

| 提交 | 关联场景 | 结果 |
| --- | --- | --- |
| [084ad75](https://github.com/uluckyXH/Chat-Codex/commit/084ad75) | Codex 协议 | 修复此前的协议清单失败。新增默认、实验和参考主线三个固定样本，检查沙箱重试的请求归属。871 项全量通过 |
| [11a3151](https://github.com/uluckyXH/Chat-Codex/commit/11a3151) | 安全更新 | `axios 1.22.0`、`es-toolkit 1.54.0`。871 项全量和 10 组独立安装检查通过 |
| [61434ee](https://github.com/uluckyXH/Chat-Codex/commit/61434ee) | 3、9 至 12、34 | 新会话只取当条图文。跳过、取消、超时后检查下一条无关任务，确认无残留附件。231 项通过 |
| [b3c56bd](https://github.com/uluckyXH/Chat-Codex/commit/b3c56bd) | 5、6、14 至 25、31 | 统一私聊输入、保留草稿、提示超时和待核实状态、群内目标校验。225 项通过，另跑 CLI 回环联调 |
| [fc55c1d](https://github.com/uluckyXH/Chat-Codex/commit/fc55c1d) | 1、4、13、32 至 36 | 浏览页编号、菜单退出、权限作用范围、压缩确认和命令纠错。238 项通过 |
| [9aea297](https://github.com/uluckyXH/Chat-Codex/commit/9aea297) | 2、36 | 以原模型 ID 与名称校验编号，处理 `model/list/changed`，按实际列表生成用法。314 项通过 |
| [03b2344](https://github.com/uluckyXH/Chat-Codex/commit/03b2344) | 26 至 28 | 飞书「其他」输入框、逐题作答、部分提交、全部跳过和 Unicode 长度。145 项通过 |
| [41d4cec](https://github.com/uluckyXH/Chat-Codex/commit/41d4cec) | 7、29、30 | 文字审批更新原卡，编辑失败不能重新授权。明确失败可重试，结果未知只提示核实。295 项通过 |
| [595db9d](https://github.com/uluckyXH/Chat-Codex/commit/595db9d) | 飞书 SDK | 1.78.0。909 项全量、11 组独立安装检查通过。保留原密钥登录方式 |
| [3eeb6e6](https://github.com/uluckyXH/Chat-Codex/commit/3eeb6e6) | 8 | 微信第一条暂存提醒立即发出，其后两秒内不重复提醒。按顺序保留附件，超限仍提示。61 项通过 |
| [aa8c765](https://github.com/uluckyXH/Chat-Codex/commit/aa8c765) | 5、6、19、21 至 24、26 | 简化「其他」答法与帮助。收到明显少填或越界的单个数字时就地纠错。264 项通过 |
| [062f0e1](https://github.com/uluckyXH/Chat-Codex/commit/062f0e1) | 9、10、17、18、20 | 审批和问答重叠时，数字和跳过不会误投递。未确认归属的图片、重看和补发有单独引导。296 项通过 |

## 最终核验

| 检查 | 结果 |
| --- | --- |
| `npm test`，带本地参考仓库 | **912 通过，0 失败，0 跳过**。包括 TUI、渠道、问答、审批、模型、会话及协议测试 |
| 干净副本，`npm ci --offline --ignore-scripts` 后 `npm test` | 911 通过，0 失败，1 跳过。唯一跳过项依赖未随仓库提交的本地 Codex 源码。固定协议样本仍执行 |
| `node scripts/test-codex-interop.mjs` | **14 个场景通过**。真实 CLI 连接本机模拟模型，核对模型下一次请求中的实际题目和选项。包括暂停题 `2 1 3`、可选题 `２，１`、按行作答、首条消息、写锁与旁白 |
| `scripts/audit-codex-protocol.mjs` | `0.180.0-default`、`0.180.0-experimental`、`main-f8cc658d` 三组方法及受检字段均无差异。新增账号操作仍不开放，`thread/images/read` 继续作为候选，MCP 征询继续暂缓 |
| `npm run test:package` | **11 组检查通过**。从 tarball 独立安装，核对 190 个运行模块、CLI 入口、SDK 回调、飞书和 Lark 连接配置。实际解析 SDK 1.78.0、Axios 1.22.0、es-toolkit 1.54.0 |
| `npm audit --include=dev`、`npm audit --omit=dev` 和 OSV | 两次 npm 审计零命中，升级后锁定的 98 个版本在本次 OSV 复查中零命中。只反映查询时可识别的已知公告 |

### 实现取舍和真机边界

- 简写只适用于可确认归属的输入。多个问题每题一项，不能把 `123` 猜作三道题。多组题、旧回复或群聊需要按提示定位。自由聊天保留为普通补充。已答部分不会被整组示例覆盖。
- 微信维持 `2.4.10` 协议。暂存提醒采用首条立即反馈，两秒内合并后续提醒。默认 `silent`，`brief` 只发合并旁白。不模拟工具进度，不承诺免限流。
- 飞书卡片编辑属于尽力更新。编辑请求失败时旧按钮可能仍显示，服务端会拒绝再次执行。测试使用 SDK、合成事件与模拟传输，没有接入真实租户。
- 尚未向真实微信、飞书或在线模型发测试消息。发版前还应在获准的测试账号上确认手机渲染、群权限、长连接重连、跨设备到达顺序和平台回执。
