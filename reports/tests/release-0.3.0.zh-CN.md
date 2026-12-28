# Chat-Codex v0.3.0 发布验证

已核对 [GitHub Release](https://github.com/uluckyXH/Chat-Codex/releases/tag/v0.3.0) 与 [npm 包](https://www.npmjs.com/package/chat-codex/v/0.3.0)。GitHub 的 `v0.3.0` 标签与 npm 的 `gitHead` 均指向 [25bb5fc](https://github.com/uluckyXH/Chat-Codex/commit/25bb5fc7f2d7042ccf74bf4b2b3162443b02f65d)。验证时，GitHub Latest 和 npm `latest` 指向同一版本。

## 发布验证

| 检查 | 结果 |
| --- | --- |
| 发布前测试 | 1022 项通过，零失败、零跳过 |
| 本机 Codex CLI 0.180.0 互操作 | 30 组通过，包含新旧 MCP 工具审批、定时任务、会话恢复及微信和飞书交互。使用回环模型与模拟渠道 |
| 安装包 | 13 项检查通过，包含 207 个运行模块。目录发布演练与已验证的候选包完整性一致 |
| 依赖 | 发布前全量与生产 npm 审计均无已知漏洞。OSV 核查锁文件中的 98 个版本，另对隔离安装得到的 96 个版本用 npm 与 OSV 复核，均无命中。结果仅反映核查时收录的公告 |
| 正式包 | 从官方源下载的压缩包与候选包逐字节一致。含 1042 个文件，压缩后 4,318,310 字节 |
| 默认安装 | 新缓存、临时全局目录执行 `npm install -g chat-codex`，版本命令输出 `0.3.0`。依赖树检查通过，飞书 SDK 为 `1.78.0`，`chat-codex timer --help` 可用 |

发布验证没有启动真实机器人或进行真实账号收发测试。仓库安装文档在正式发布后更新，发布标签保持对应 npm 的源码提交。

## 完整性

```text
SHA-512  sha512-tPF6c9Ht5zGHp57wMfCOZPVxyTnVoxq3i2DkcEenEqMchvYbHFZYl4Bx1U14iidZnmS498VAhMkvdQpt3o1eMQ==
```

[发布说明](../../docs/releases/v0.3.0.zh-CN.md) · [定时任务与性能](bound-reminder-session.zh-CN.md) · [MCP 审批](mcp-tool-approvals.zh-CN.md)
