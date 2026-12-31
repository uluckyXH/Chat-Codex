# Chat-Codex 0.3.0 之后的渠道与依赖验证

基于 `3db6afd`，分批验证 [ws 修复](https://github.com/uluckyXH/Chat-Codex/commit/6e9d406)、[飞书 SDK 适配](https://github.com/uluckyXH/Chat-Codex/commit/6dbe84a) 和本次微信媒体下载改动。验证使用 Node.js 26.14.0、npm 11.21.3 和 Codex CLI 0.180.0。安装包由本地源码临时构建，版本号仍为 `0.3.0`。已发布的同版本包不含这些修复。

## 回归结果

| 验证范围 | 结果 |
| --- | --- |
| `npm test` | 安全更新后 1038 项、飞书升级后 1041 项、微信调整后 1052 项全部通过，最终无跳过 |
| `npm run test:codex` | 30 个场景通过。使用本机 CLI、回环模型和模拟消息渠道，覆盖冷启动、会话恢复、问答、MCP 审批、旁白和定时任务 |
| `npm run test:package -- --keep` | 13 组通过，覆盖 208 个运行模块、独立安装、实际 SDK 分发、飞书和 Lark 长连接配置、卡片回调及依赖版本 |
| Node.js 24.22.1 | 编译后单独运行微信和飞书的单元、集成测试，共 219 项通过，与全量测试有重叠 |
| 安全审计 | `npm audit --include=dev`、`npm audit --omit=dev` 均为 0。隔离运行 `npm ci --ignore-scripts`，98 个依赖版本与锁文件一致 |

## 重点核对

- **依赖**　从实际安装的飞书 SDK 和 Ink 分别解析到 `ws@8.23.4`。模拟本机仍安装 `8.23.2` 时，打包检查按预期阻止旧版本进入发布包。[npm 公告检查](https://docs.npmjs.com/cli/v11/commands/npm-audit/)与 [OSV 批量查询](https://google.github.io/osv.dev/post-v1-querybatch/)交叉核对了锁文件和隔离安装包中 110 个不同的公开包名与版本组合，均未匹配已知公告。上游部分时间戳晚于会话日期，结果按本次实际下载的包和审计快照记录。
- **飞书**　[SDK 1.79.0](https://github.com/larksuite/node-sdk/pull/245) 的智能体标记和同步关联 ID 能进入事件分发。验证私聊、群聊、真人 @ 智能体、群权限目标、先后顺序相反的同步副本、跨用户及跨群隔离、不同引用、同文重发与去重过期。
- **微信**　保留稳定版协议 `2.4.10`。对照[腾讯 3.1.0-beta](https://github.com/Tencent/openclaw-weixin/releases/tag/v3.1.0-beta)验证 DNS 混合地址、初始与跳转地址、响应头与流式字节限制、下载中止和超时、临时文件清理、引用恢复、失败附件与正常图文共存。用公开 npm 元数据验证真实 HTTPS 下载。定时投递沿用受信的持久化上下文。

真实微信收发、飞书租户长连接和手机端卡片展示未在本次测试中操作。未发布 npm 或 GitHub Release。
