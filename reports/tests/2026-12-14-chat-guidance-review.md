# 微信与飞书交互引导排查

2026-12-14 · 基线 `a215ae8` · 关联[问答与审批设计](../../docs/2026-12-14-chat-replies-and-approvals.zh-CN.md)

本次在本机模拟聊天，检查用户照提示操作后，消息实际进入哪个会话、哪个任务和哪个输入框。以下是当前实现的复现结果及后续建议，尚未修改运行代码。

## 优先处理可能送错内容或选错会话的情况

| 操作顺序 | 复现结果 | 建议验收标准 |
| --- | --- | --- |
| 在会话 A 单发一张图，收到暂存提示后用 `/new`，再给新会话 B 发普通文字 | B 的第一条任务带上了 A 暂存的图片。改用 `/resume` 切换到已有会话也能复现 | 暂存附件归属原会话。切换成功后不能自动带入 B，回执说明旧附件如何处理。切换失败时不丢原附件 |
| 单发图片，再发 `/plan 看这张图`、`/code 看这张图` 或 `/sendfile 把图片转成文件` | 分别测试三个命令，当前任务都没带图片。下一条无关普通消息却带上了图片 | 对能承接附件的任务，文字和图片一起交付一次。无法承接时先告知用户，明确说明附件是否仍在等待，避免静默发给后续任务 |
| 输入 `/resume` 进入会话选择，单发图片，再按附件提示发 `/cancel` | 回执为「已退出切换会话」，图片仍在等待。下一条普通消息会携带该图 | 必须让用户知道取消的对象。存在多个待处理操作时，按明确提示处理，回执说明剩余待办。不能提示可取消附件却只退出菜单 |
| 准备按时间固定排序的 12 个可选会话。`/resume` 后回 `n` 进入第二页，分别重试 `1`、`/use 1`、`/resume 1` | 第二页第 1 项是第 11 个会话。直接回 `1` 进入第 11 个会话，两条带命令的回复却进入第 1 个会话 | 选择期间三种写法按同一页、同一份列表定位。列表失效时提示刷新，不能重新排序后按旧数字切换 |

相关代码见[入站消息处理](../../src/bridge/bridge.ts)、[附件暂存](../../src/bridge/inbound-media.ts)、[计划与执行命令](../../src/bridge/commands/collaboration-command.ts)、[文件任务](../../src/bridge/commands/sendfile-command.ts)、[取消命令](../../src/bridge/commands/cancel-command.ts)和[会话选择](../../src/bridge/session-flow.ts)。

## 回答、状态和卡片提示

| 场景 | 复现结果 | 建议验收标准 |
| --- | --- | --- |
| 单道可选文字题未回答，发 `/status`、`/cancel`、`/q`，再回复「跳过」 | 状态只显示运行中，取消提示没有可取消的操作，重看仍有题目。「跳过」最终作为原文答案提交 | 状态区分可选题和暂停题。只有提示允许跳过时才把「跳过」作为动作，跳过后原题关闭，不能把这两个字当作答案发送 |
| 暂停中的文字题，发 `/cancel` 后再发 `/q` | 题目仍然存在。发 `/a0` 才跳过，回执仅为「已提交 Codex 输入。」 | `/help` 说明 `/cancel` 的适用范围。当前不可取消时明确指向跳过本题或停止任务。跳过成功要说明结果 |
| 没有会话目录时发 `/sessions cwd`，再发普通任务 | 列表显示 0 个目录，却要求回编号。下一条普通任务被目录选择拦截，模拟 Codex 收到 0 个任务 | 空列表不进入选择状态，只展示当前可用的操作。下一条任务正常进入会话创建或绑定流程 |
| 飞书私聊发 `/model all`，在卡片点击列表中的隐藏模型 | 卡片显示「已选择」，随后提示「未找到模型」，实际模型设置没变 | 按钮保留列表范围，成功后才显示已切换。失败保留可用的重试入口并说明原设置未变 |
| 飞书未绑定会话时发 `/goal`，微信发无效的 `/progress` 参数 | 飞书提示「当前微信上下文」。微信错误提示只列 `silent`、`brief`，而 `/progress default` 实际可用 | 文案复用当前渠道的名称和能力，错误提示与帮助中的可用操作一致 |

相关代码见[问答处理](../../src/bridge/pending-input.ts)、[状态面板](../../src/bridge/status-text.ts)、[目录列表](../../src/bridge/session-directory.ts)、[飞书卡片](../../src/channels/feishu/feishu-action-card.ts)、[模型命令](../../src/bridge/commands/model-command.ts)、[目标命令](../../src/bridge/commands/goal-command.ts)和[进度命令](../../src/bridge/commands/progress-command.ts)。

## 验证范围

使用项目的 MockChannelAdapter、MockCodexAdapter、微信投递策略和飞书模拟传输。检查了模拟 Codex 的实际输入、会话 ID、问答回写、卡片回执和模型设置。图片使用虚拟附件路径，未读取真实图片，未连接线上微信、飞书或模型服务。

下列既有测试共 203 项通过。上表的复现检查单独执行，未计入这 203 项。

```sh
npm run build && node --test \
  dist/tests/unit/bridge-command-router.test.js \
  dist/tests/unit/command-parser.test.js \
  dist/tests/unit/pending-input.test.js \
  dist/tests/integration/bridge-mock.test.js \
  dist/tests/integration/feishu-bridge.test.js \
  dist/tests/integration/feishu-quoted-input.test.js \
  dist/tests/integration/weixin-quote-protocol.test.js
```
