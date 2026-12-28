# MCP 工具审批回归

在本机 Codex CLI 0.180.0、Node.js 26.14.0 上，使用临时 `HOME`、`CODEX_HOME`、本地回环模型、无外部副作用的 [MCP 测试服务](../../scripts/fixtures/approval-mcp.mjs)、微信 HTTP 和飞书 SDK 测试桩。没有接入用户的真实 MCP 服务、微信或飞书账号。

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1022 项通过，零失败、零跳过 |
| `npm run test:codex` | 30 组通过，含 8 组 MCP 互操作 |
| `npm run test:package` | 13 项通过，安装包包含 207 个运行模块 |

## 复现和验证

修复前用本机 CLI 对测试工具发起调用，接口发出带 `codex_approval_kind=mcp_tool_call` 的空表单。桥接端直接回复 `cancel`。关闭测试配置中的 `tool_call_mcp_elicitation` 后，同一次测试走旧版 `item/tool/requestUserInput`，也被取消。

[互操作脚本](../../scripts/test-codex-interop.mjs)分别在两种路径下模拟微信允许、微信拒绝、飞书允许和飞书拒绝。允许时 CLI 收到工具成功标记。拒绝时模型输入记录了拒绝或取消，未收到工具结果。两种渠道都只发一份最终答复。静默模式没有隐藏审批。

- [协议映射](../../tests/unit/mcp-approval.test.ts)验证单次允许、按会话允许、拒绝、取消、凭据保护和旧版标签。带输入字段、验证挑战、网址或无可信标记的请求不能映射为工具授权。
- [适配器](../../tests/unit/app-server-codex-adapter.test.ts)验证不同线程、未知轮次、服务端撤回、过期后迟到的回复以及中止时的取消回写。测试先等待子进程写完回执，再核对 `cancel`。中止和撤回用例各重复五次通过。
- [微信多项审批](../../tests/integration/chat-approvals.test.ts)验证旧引用、上一轮已经到达的消息和其他人的回复不能授权下一项。[飞书群审批](../../tests/integration/feishu-group-security.test.ts)验证多项并发时必须选定目标，群权限与单次授权限制继续生效。私聊卡片另测换人点击及重复点击。
- 常规审批、问答、定时任务、休眠恢复和补发随全量测试回归。未实测真实手机通知、线上租户卡片渲染、外部服务业务逻辑或第三方账号权限。

具体操作见[微信与飞书的 MCP 工具审批](../../docs/mcp-tool-approvals.zh-CN.md)。
