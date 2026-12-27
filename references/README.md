# 参考源码索引

本目录只提交这个 README，用来说明相关参考源码从哪里获取。实际下载的源码、npm 包、解包目录和第三方仓库都只保留在本地，不提交到本项目仓库。

## 放置规范

- 第三方 Git 源码仓库统一放在 `references/<repo-name>/`，例如 `references/openclaw-lark/`、`references/openai-codex/`。
- 只有 npm 包、没有必要直接使用 Git 仓库时，下载和解包目录放在项目根目录的 `<package>-npm/`，例如 `openclaw-weixin-npm/`。
- `references/` 下除本 README 外的内容全部被 Git 忽略。
- `openclaw-weixin-npm/` 和 `openclaw-lark-npm/` 被 Git 忽略。
- 不下载完整 OpenClaw 源码；只下载需要参考的通讯渠道插件源码或插件 npm 包。

## 2026-12-14 · 定时任务实装核对

本地 Codex 参考源码从 `57b4f222` 快进 37 个提交至 [`f17d7446`](https://github.com/openai/codex/commit/f17d7446c4b821ac149463cef4e1b4029bb2705a)。两次提交间 `codex-rs/app-server-protocol/src/protocol` 无差异。使用本机 CLI 0.180.0 与回环模拟模型核验动态工具、隔离环境、重启与定时轮次。见[验证记录](../reports/tests/codex-reminder-tools-and-weixin.zh-CN.md)。

## 2026-12-14 · Codex 工具与微信投递

本地 Codex 参考源码从 `a75f23f4` 再快进 4 个提交至 [`57b4f222`](https://github.com/openai/codex/commit/57b4f222c3bfeef192c998d28e20a769d102f86e)。本机 CLI `0.180.0` 用于真实工具调用和线程恢复检查。按需对照 OpenClaw [`0afc1c84`](https://github.com/openclaw/openclaw/commit/0afc1c84c2a4a04ffba4357fcfef76058a5dc646) 的调度和投递模块，以及腾讯微信 [v2.4.10](https://github.com/Tencent/openclaw-weixin/tree/v2.4.10) 发布源码和 `ffc7ae16` 主线。详见[实验记录](../reports/tests/codex-reminder-tools-and-weixin.zh-CN.md)及[当前设计](../docs/codex-reminder-tools.zh-CN.md)。

## 2026-12-14 · 定时提醒初查

Codex 参考仓库从 `f8cc658d` 快进 25 个提交，到达 [`a75f23f4`](https://github.com/openai/codex/commit/a75f23f4b4f7a6b7e55d50451572af5383b1bdc2)。本机和 npm 稳定版均为 `0.180.0`。核对了最新 SDK 工具恢复、线程队列、隔离线程与结构化输出。微信参考 [`ffc7ae16`](https://github.com/Tencent/openclaw-weixin/tree/ffc7ae1686e84da944579af37f4fbef522183688)，飞书 SDK `1.78.0`。见[源码与协议核验](../reports/tests/2026-12-14-reminder-feasibility.md)和[设计提案](../docs/2026-12-14-natural-language-reminders.zh-CN.md)。

## 2026-12-14 复核

本轮[渠道适配计划](../docs/2026-12-14-channel-adaptation-plan.zh-CN.md)和[协议与实测结果](../reports/tests/2026-12-14-channel-compatibility.md)按实际读取的提交和 npm 发行物记录。以下版本供复核，运行依赖仍以主项目锁文件为准。

- Codex 本地参考仓库从 `640a5d9e` 快进 597 个提交到 [`f8cc658d`](https://github.com/openai/codex/commit/f8cc658d4616a071489aa0d2d67a04b57cb20412)，与远程 `main` 一致。另从本机 CLI `0.180.0` 导出默认与实验协议。
- 微信参考包仍为 `2.4.10` 和 `3.0.0-beta-1`。对照[腾讯主线 ffc7ae16](https://github.com/Tencent/openclaw-weixin/tree/ffc7ae1686e84da944579af37f4fbef522183688)的类型、请求和入站代码。
- 飞书参考插件仍为 `2026.7.16` 和 `2026.8.5-beta.0`，本地参考仓库和远程均为 [`dde0be36`](https://github.com/larksuite/openclaw-lark/commit/dde0be3680d6fd5443cab426c8f4b3216266346a)。实际锁定 SDK `1.77.0`，候选 [`1.78.0`](https://registry.npmjs.org/@larksuiteoapi/node-sdk/1.78.0) 只在临时目录解包和试装。已核对 npm 完整性，候选 tarball SHA-256 为 `edc9da106b1e161b542b075db407c11eff593227ac5f324d9cf13c4e74010990`。

## 2026-12-12 复核

本轮[开发计划](../docs/2026-12-12-adaptation-plan.zh-CN.md)和[核验报告](../reports/tests/2026-12-12-adaptation-baseline.md)区分参考版本、已安装依赖和功能验收。下表各包均已将本地 tarball 的 SHA-512 与该版本 npm `dist.integrity` 对照。稳定插件复用已下载的包，预发布插件及候选 SDK 仅作隔离对比。

| npm 包 | 版本与用途 | 本地解包路径 | tarball SHA-256 |
| --- | --- | --- | --- |
| [@tencent-weixin/openclaw-weixin](https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/2.4.10) | 2.4.10，latest | `openclaw-weixin-npm/extracted/openclaw-weixin-2.4.10/` | `69dd18af16a992edbe3700d244f9591ab52f5f58abfe976a9f1250bd8eacdbbb` |
| [微信 beta](https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/3.0.0-beta-1) | 3.0.0-beta-1 | `openclaw-weixin-npm/extracted/openclaw-weixin-3.0.0-beta-1/` | `8768bbcbd41fd29e5adee2cb1e7c9ec46de368bfa3d1d245a65d3d8fb164064d` |
| [@larksuite/openclaw-lark](https://registry.npmjs.org/@larksuite/openclaw-lark/2026.7.16) | 2026.7.16，latest | `openclaw-lark-npm/extracted/openclaw-lark-2026.7.16/` | `1d69f11ede0af19cef48e1f80abb98e35b7f34e8f9df7942527551c8824a61fa` |
| [飞书 beta](https://registry.npmjs.org/@larksuite/openclaw-lark/2026.8.5-beta.0) | 2026.8.5-beta.0 | `openclaw-lark-npm/extracted/openclaw-lark-2026.8.5-beta.0/` | `a2d30633e248b1181fe864eea71d2acf6178cc466947ca25ca9288485db9cef4` |
| [@larksuiteoapi/node-sdk](https://registry.npmjs.org/@larksuiteoapi/node-sdk/1.77.0) | 1.77.0，latest | `openclaw-lark-npm/extracted/node-sdk-1.77.0/` | `c5e0ea043bf16d42d93d3af0e6fd07d1fcb3158713e9433682e9fa06c71b0ae1` |

复核时用 `npm view <包名> dist-tags --json --registry=https://registry.npmjs.org` 区分 latest 和 beta。按下文的 `npm pack --ignore-scripts` 方式固定版本，解包到独立目录。微信重点对照 `CHANGELOG.zh_CN.md` 和 `src/api/api.ts`，飞书重点对照 `src/tools/ask-user-question.js` 和 `src/channel/event-handlers.js`。实际服务继续使用项目自己的 adapter。

## 微信插件源码

本项目只参考 `@tencent-weixin/openclaw-weixin` 这个 npm 包里的微信通讯能力，不需要下载完整 OpenClaw 源码，也不依赖 OpenClaw CLI、gateway、host runtime 或 channel runtime。

- 包名：`@tencent-weixin/openclaw-weixin`
- 当前源码协议基线及默认上报 `channel_version`：`2.4.10`；已安装／运行中的旧程序须重新构建和重启才生效
- 2026-12-12 复核 npm latest 仍为 `2.4.10`。ID、回执、引用和收发测试见[实施文档](../docs/2026-10-15-weixin-2.4.10-protocol-implementation.zh-CN.md)
- npm beta 已从 10 月的 `2.4.9-beta.0` 变为 `3.0.0-beta-1`，选择性跟进见[微信适配设计](../docs/2026-12-12-weixin-design.zh-CN.md)
- 本地临时目录：`openclaw-weixin-npm/`
- 稳定包解压至 `openclaw-weixin-npm/extracted/openclaw-weixin-2.4.10/`，保留旧版供对照
- 历史评估见[2026-10-15 微信发送失败排查与方案](../docs/2026-10-15-weixin-prepare-failed-analysis.zh-CN.md)
- 后续设计：[微信／飞书长文本投递与新版适配](../docs/2026-10-15-channel-long-text-delivery-design.zh-CN.md)，长文本／通用发送恢复仍待实施；微信新版协议工作单独验收
- 摘要链路补充：[OpenClaw 中途摘要到微信](../docs/2026-10-15-openclaw-weixin-commentary-analysis.zh-CN.md)。仅定向读取宿主 main `72cc53bfce336777f23fbe941af10ad9abe4d8ae` 的事件转换与分发文件，未下载完整仓库，也不引入宿主依赖。

在项目根目录执行：

```bash
mkdir -p openclaw-weixin-npm
npm pack @tencent-weixin/openclaw-weixin@2.4.10 --ignore-scripts --registry=https://registry.npmjs.org --pack-destination openclaw-weixin-npm
mkdir -p openclaw-weixin-npm/extracted/openclaw-weixin-2.4.10
tar -xzf openclaw-weixin-npm/tencent-weixin-openclaw-weixin-2.4.10.tgz -C openclaw-weixin-npm/extracted/openclaw-weixin-2.4.10 --strip-components=1
```

可选校验：

```bash
shasum -a 256 openclaw-weixin-npm/tencent-weixin-openclaw-weixin-2.4.10.tgz
```

当前已知 SHA-256：

```text
69dd18af16a992edbe3700d244f9591ab52f5f58abfe976a9f1250bd8eacdbbb  tencent-weixin-openclaw-weixin-2.4.10.tgz
```

常用参考文件：

- `src/messaging/inbound.ts`：入站消息转换和 `context_token` 处理。
- `src/messaging/send.ts`：出站文本和媒体消息请求构造。
- `src/messaging/process-message.ts`：OpenClaw 消息管线参考行为。
- `src/api/api.ts`：底层微信 API 调用。
- `src/api/types.ts`：微信 API 请求和响应类型。

## 飞书插件源码

本项目如需参考飞书通讯渠道，只下载飞书 OpenClaw 通讯渠道插件源码，不下载完整 OpenClaw 源码。

- 官方配置文档：`https://www.feishu.cn/content/article/7613711414611463386`
- 源码仓库：`https://github.com/larksuite/openclaw-lark`
- npm 包名：`@larksuite/openclaw-lark`
- npm 包页面：`https://www.npmjs.com/package/@larksuite/openclaw-lark`
- 2026-12-12 复核 npm latest 仍为 `2026.7.16`
- npm beta `2026.8.5-beta.0` 已做表单回调源码对比，稳定版基线保持不变
- 当前 npm tarball：`https://registry.npmjs.org/@larksuite/openclaw-lark/-/openclaw-lark-2026.7.16.tgz`
- 本地临时源码目录：`references/openclaw-lark/`
- 2026-12-12 执行快进拉取后，HEAD 仍为 `dde0be3680d6fd5443cab426c8f4b3216266346a`，与此次 `origin/main` 一致。10 月由 `6d95621526c37fb8952953bfb9264ac185cedcdb` 更新到此提交
- 注意：该 Git HEAD 的 `package.json` 仍为 `2026.7.9`；发布版比较使用 npm 包，不能混用版本号
- 本地 npm 解包目录：`openclaw-lark-npm/extracted/openclaw-lark-2026.7.16/`；旧版目录保留
- 本地 tarball 文件名：`larksuite-openclaw-lark-2026.7.16.tgz`
- 当前 tarball SHA-256：`1d69f11ede0af19cef48e1f80abb98e35b7f34e8f9df7942527551c8824a61fa`
- Chat-Codex 的飞书 SDK 已从 `1.71.1` 升级到 `1.77.0`，独立安装包验证见[测试报告](../reports/tests/2026-12-12-adaptation-implementation.md)。飞书参考插件仍仅供对照。

在项目根目录执行：

```bash
git clone --depth 1 --filter=blob:none https://github.com/larksuite/openclaw-lark.git references/openclaw-lark
```

如果目录已存在，只更新这个插件仓库：

```bash
git -C references/openclaw-lark pull --ff-only
```

下载稳定发布包供对照：

```bash
mkdir -p openclaw-lark-npm
npm pack @larksuite/openclaw-lark@2026.7.16 --ignore-scripts --registry=https://registry.npmjs.org --pack-destination openclaw-lark-npm
mkdir -p openclaw-lark-npm/extracted/openclaw-lark-2026.7.16
tar -xzf openclaw-lark-npm/larksuite-openclaw-lark-2026.7.16.tgz -C openclaw-lark-npm/extracted/openclaw-lark-2026.7.16 --strip-components=1
```

常用参考文件：

- `package.json`：包名、版本、peer dependency 和入口配置。
- `openclaw.plugin.json`：OpenClaw 插件声明。
- `index.ts`：插件入口。
- `src/`：飞书通讯渠道实现。
- `tests/`：官方插件测试用例。

## Codex 协议参考

Codex 不是微信插件源码；只有在需要核对 Codex app-server、exec JSONL 或审批协议时，才拉取 OpenAI Codex 官方仓库作为本地参考。

本地临时目录：`references/openai-codex/`

```bash
git clone --depth 1 --filter=blob:none https://github.com/openai/codex.git references/openai-codex
```

已有目录先确认没有本地改动，再 fast-forward 更新：

```bash
git -C references/openai-codex status --short
git -C references/openai-codex pull --ff-only
git -C references/openai-codex log -1 --format='%H %cI %s'
```

**2026-12-12** 在干净的 main 上执行 `git pull --ff-only --no-rebase`，从 `bb64b894fd67158be0f874872e6d7bfe717e7368` 更新到 [`640a5d9e2442628656617620ff45059c2c2aacc2`](https://github.com/openai/codex/commit/640a5d9e2442628656617620ff45059c2c2aacc2)（提交时间为北京时间 2026-12-12 16:40:08）。HEAD 与本次拉取的 `origin/main` 一致，工作区干净。本机 shell CLI 与 npm latest 均为 `0.177.3`，alpha 为 `0.178.0-alpha.3`。默认和实验导出与主线分别核对，详见[本轮协议设计](../docs/2026-12-12-codex-protocol-design.zh-CN.md)。更新参考不会升级运行中的 CLI。

### 2026-10-15 历史基线

当日从 `92bc601ad60542c92bf0bb1e7a2eb70b84ac49d2` 更新到 `bb64b894fd67158be0f874872e6d7bfe717e7368`（提交时间为北京时间 2026-10-15 11:48:33）。

同日后续重新 fetch，HEAD 与 origin/main 仍一致，参考工作区干净。本机 shell CLI 为 `0.162.1`，当次 npm latest 同为 `0.162.1`、alpha 为 `0.163.0-alpha.11`。已从本机 CLI 导出默认和 experimental TypeScript schema；本项目启用了 experimentalApi。原审计见[能力审计](../docs/2026-10-15-codex-cli-compatibility-audit.zh-CN.md)，本批中间件适配及真实 CLI 只读验证已完成，见[实施进度](../docs/2026-10-15-codex-cli-protocol-implementation.zh-CN.md)。真实模型／渠道场景单列验收。

## 提交规则

- `references/` 下除本 README 外的内容不提交。
- `openclaw-weixin-npm/` 和 `openclaw-lark-npm/` 不提交。
- 不提交 npm tarball、解包源码、第三方源码仓库或运行态文件。
