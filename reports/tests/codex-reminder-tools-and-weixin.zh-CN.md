# 实验记录 · Codex 工具调用、OpenClaw 调度和微信投递

[新的接入方案](../../docs/codex-reminder-tools.zh-CN.md) · [可自由输入的实验脚本](../../scripts/experiments/reminder-lab.mjs)

本次分别验证了模型能否决定何时建任务、任务是否落入数据库、到期能否独立触发，以及 OpenClaw 如何将消息交给微信。前三项用了本机真实 Codex 模型和临时存储。微信部分采用源码核对与假 HTTP，**没有向真实微信或飞书账号发送任何消息**。

## 一、真实模型和本地计时器

使用本机已配置的 Codex CLI `0.180.0`，通过项目的 [AppServerRpcClient](../../src/codex/app-server/rpc-client.ts) 建立新的隔离临时线程。客户端只注册一个提醒工具，校验隔离成功后才传入虚构的中文口语。模型没有项目文件、聊天历史和其他工具。下列真实输入没有作为示例写进模型指令，也没有提供候选答案。

### 创建进程退出后，三分钟还能到点吗

独立实验使用只支持相对时间的 `schedule_reminder` 工具。用户原话如下。

> 我把面焖上了，待会儿怕写代码写入迷，麻烦你隔个三分钟喊我一声，别糊锅。

收到模型发起的 `item/tool/call`。工具参数如下。

```json
{"after_seconds":180,"text":"看看锅里的焖面，别糊锅了。"}
```

宿主用入站时间加 180 秒写入临时 SQLite，提交后返回任务编号。CLI 和写入进程都退出。另一个进程打开同一个文件，读到剩余约 132 秒的任务，等到原定时间后在事务中领取并写入本地收件箱。记录的实际间隔为 **180,002 毫秒**。再次运行领取程序，收件箱仍只有一条。两毫秒是这次本地测量的差值，不代表服务精度，更不代表微信延迟。

### 八轮自由对话

下面换用仓库实验脚本的 `manage_reminder` 工具。八条输入来自同一真实对话，按轮记录工具动作并复查 SQLite。固定日期按实验机的墙钟换算，表内用相对日和北京时间展示。

| 轮次 | 输入 | 工具和数据库结果 |
| --- | --- | --- |
| 1 | 以后逢礼拜二，我一般傍晚六点下班，离下班还差一刻钟的时候敲我一下，工时老忘了填。 | 创建 1，每周二 17:45，填工时 |
| 2 | 刚才那件事改到午休结束后十分钟，我中午歇到一点半。哪天照旧。 | 修改同一条 1，版本 2，每周二 13:40。没有多建 |
| 3 | 把「明早九点提醒我领快递」这句话翻译成英文。只翻译，别给我定。 | 只翻译，未改库 |
| 4 | 每周五叫我给花换水。 | 追问「每周五几点提醒你给花换水？」未改库 |
| 5 | 就下午五点半吧。 | 创建 2，每周五 17:30 |
| 6 | 先前那两件都不动，另外，打现在起过两个半钟头招呼我起身走走。 | 创建 3，相对 9,000 秒 |
| 7 | 跟工时有关的那项不用了，其他留着。 | 只取消 1，版本 3。2 和 3 保持活动 |
| 8 | 明儿早上差十分九点叫我出门带把伞。 | 创建 4，次日 08:50 |

八轮结束后数据库共四条记录，三条活动、一条已取消。另开临时线程测试「这杯乌龙刚倒上水，二十秒一到就喊我出汤，我去拿杯子」。模型提交 20 秒计时，等待下一轮回复期间本地收件箱按期触发了一次。随后创建并取消周四 12:30 的会议室提醒。退出实验后没有后台进程继续轮询。

这些样本证明模型确实能在会话中调用工具。不能据此承诺每种说法都能理解，尤其是「把那个提前一点」「别再像昨天那样」等信息不全的表达。评估标准应同时看任务内容、原任务 ID、是否该写入、有没有误建和是否误改其他项。

### 如何自己换句话测试

在仓库根目录、已安装兼容的 Node.js 和 Codex CLI 时使用。脚本依赖 `node:sqlite`，建议使用 Node 22.13 或更新的受支持版本。`--self-test` 只测试计时计算和存储。`--live` 才会使用本机配置的模型，可能消耗额度。请只用无敏感内容的句子。

```sh
npm run build
node scripts/experiments/reminder-lab.mjs --self-test
node scripts/experiments/reminder-lab.mjs --live
```

进入后每行输入自己的话，按回车。看 `TOOL` 记录真实调用，`ACTIVE` 查看当前临时库，`LOCAL_INBOX` 表示到点。`MODEL` 只显示模型文本。要看到短计时结果请保持进程运行。Ctrl+D 退出。每次启动创建独立临时目录，路径打印在终端，数据库可能保留到系统清理临时目录。实验不读取正式 Chat-Codex 状态库，也不能收发真实渠道消息。

实验仅覆盖北京时间、相对时长、一次性固定时间、每周重复、列表、单项修改及取消，每轮最多一次写入。三分钟跨进程恢复使用的是单独的一次性验证程序。常驻服务恢复、权限、多个聊天的并发隔离与真实投递均未上线。脚本不在 npm 发布清单内。

## 二、现有 Codex 会话能否随时加工具

参考仓库已快进至 [`57b4f222`](https://github.com/openai/codex/commit/57b4f222c3bfeef192c998d28e20a769d102f86e)。查看了 [SDK 对工具定义及回调重新注册的说明](https://github.com/openai/codex/blob/57b4f222c3bfeef192c998d28e20a769d102f86e/sdk/typescript/README.md#L123-L141)、[隔离工具说明](https://github.com/openai/codex/blob/57b4f222c3bfeef192c998d28e20a769d102f86e/codex-rs/app-server/README.md#isolated-dynamic-tools-experimental)以及 [App Server 请求处理](https://github.com/openai/codex/blob/57b4f222c3bfeef192c998d28e20a769d102f86e/codex-rs/app-server/src/request_processors/thread_processor.rs)。

另外使用真实本机 CLI 和回环模拟模型捕获工具声明。这一项只观察客户端协议，不评估语言理解。分别创建带工具和不带工具的持久化测试线程。退出 app-server，重开进程并携带相同定义和注册请求恢复。

| 最初创建 | 创建时对模型可见 | 恢复后对模型可见 |
| --- | --- | --- |
| 未带提醒工具 | 否 | 否 |
| 已注册提醒工具 | 是 | 是 |

在该配置中，工具说明出现在 Code Mode 的输入声明里，只看请求顶层 `tools` 会误判。恢复响应没有显式返回授权清单。声明可见不证明旧回调依然可用，正式接入须验证连接上的真实工具回写。不能为添加工具而重写用户旧线程或偷换工作目录。

### 执行引导传输核验

另用本机 Codex CLI `0.180.0`、项目 [AppServerRpcClient](../../src/codex/app-server/rpc-client.ts) 和仅监听回环地址的模拟 Responses 服务，检查[拟定的到点执行引导](../../docs/codex-reminder-tools.zh-CN.md#codex-到点执行引导)能否抵达模型请求。实验在空临时目录中启动隔离线程，未注册工具，只发起一个测试轮次。

| 发给 CLI 的内容 | 在本次模型请求中的实际位置 |
| --- | --- |
| `thread/start.developerInstructions` 中的简短执行引导 | `input` 中的 `developer` 消息 |
| `turn/start.input` 中的任务目标、原定时间、实际时间、时区和渠道显示名 | `input` 中的 `user` 消息 |
| `turn/start.turnTrigger = chat_codex_scheduled` | 仅在 `client_metadata` 观察到，未出现在模型消息正文里 |

此次核对的是角色和字段传输，使用的是当时的中文测试文本。正式设计现已改用一句英文。没有调用线上模型、创建真实计划或发送微信和飞书消息，也没有验证模型一定遵守指令。正式实现仍需在宿主侧控制工具、权限、去重和投递归属。

## 三、OpenClaw 到底怎样把消息发到微信

核对 [OpenClaw 自动化说明](https://docs.openclaw.ai/automation/cron-jobs)、[投递说明](https://docs.openclaw.ai/automation/cron-jobs/delivery)及宿主源码 `0afc1c84`。腾讯插件固定为 [npm 2.4.10](https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/2.4.10)。核对 tarball 完整性后，另把 [v2.4.10 发布标签](https://github.com/Tencent/openclaw-weixin/tree/v2.4.10)中的五个关键文件与 npm 解包文件逐一比较。`channel.ts`、`api/api.ts`、`messaging/inbound.ts`、`messaging/process-message.ts`、`messaging/send.ts` 五份均相同。

| 环节 | 源码证据 | 对 Chat-Codex 的意义 |
| --- | --- | --- |
| 理解需求 | [cron 工具说明](https://github.com/openclaw/openclaw/blob/0afc1c84c2a4a04ffba4357fcfef76058a5dc646/src/agents/tools/cron-tool-description.ts#L50-L65)与[实际新增调用](https://github.com/openclaw/openclaw/blob/0afc1c84c2a4a04ffba4357fcfef76058a5dc646/src/agents/tools/cron-tool.ts#L447-L580) | 模型可使用工具，新增动作调用 Gateway 的 `cron.add`。工具支持的参数结构不限制用户的自然语言说法 |
| 任务落地 | [Gateway 新增任务](https://github.com/openclaw/openclaw/blob/0afc1c84c2a4a04ffba4357fcfef76058a5dc646/src/gateway/server-methods/cron-add.ts#L279-L331)、[存储结构](https://github.com/openclaw/openclaw/blob/0afc1c84c2a4a04ffba4357fcfef76058a5dc646/src/cron/store/schema.ts)、[下次触发时间](https://github.com/openclaw/openclaw/blob/0afc1c84c2a4a04ffba4357fcfef76058a5dc646/src/cron/schedule.ts#L195-L245) | 宿主持久化和计算 `at / every / cron`。微信收到普通消息请求时无须知道原计划是什么 |
| 分发 | [定时结果投递](https://github.com/openclaw/openclaw/blob/0afc1c84c2a4a04ffba4357fcfef76058a5dc646/src/cron/delivery.ts#L211-L303)及[渠道发送](https://github.com/openclaw/openclaw/blob/0afc1c84c2a4a04ffba4357fcfef76058a5dc646/src/infra/outbound/deliver-channel.ts#L473-L504) | 直接通知路径带渠道、收件人和账号进入投递层。宿主有不同任务和路由模式，并非所有定时任务都一定发外部通知 |
| 记住微信上下文 | [处理入站](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/messaging/process-message.ts#L291-L295)、[保存与恢复](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/messaging/inbound.ts#L18-L80)、[账号启动](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/channel.ts#L496) | 插件按账号和用户保存最近的 `context_token`，重启后恢复。新一轮模型即使没有原聊天对象，插件仍可能找到这个值 |
| 主动投递 | [插件对 cron 的路由提示与 sendText](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/channel.ts#L249-L281)、[组装文本](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/messaging/send.ts#L58-L79)和[实际请求](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/api/api.ts#L580-L595) | 插件特别提示正确绑定 `accountId` 和 `to`，到点取最新上下文，再调用 `POST /ilink/bot/sendmessage`。没有发现定时提醒专用的微信发送通道 |
| 回执 | [微信发送函数](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/messaging/send.ts#L103-L136)、[返回给宿主的结果](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/channel.ts#L154-L174)与[宿主回执来源](https://github.com/openclaw/openclaw/blob/0afc1c84c2a4a04ffba4357fcfef76058a5dc646/src/channels/message/receipt.ts#L55-L66) | 这条文字路径返回的 `messageId` 可来自客户端，即使底层同时拿到了服务端 ID。宿主可以读取它作为来源标识。任务状态不能证明用户手机收到或已读 |

### 直接运行腾讯插件关键函数

在隔离环境中用项目现有 TypeScript 编译器加载上述发布版的上下文存取、`sendText`、`sendWeixinOutbound`、`sendMessageWeixin`、`sendMessage` 和宿主 `resolveReceiptSourceId` 函数。替换外部 HTTP、账号、日志、钩子、客户端 ID 生成和缓存目录，使用虚拟用户。这里没有启动完整 OpenClaw Gateway，也没有访问微信服务器。

- 同一账号连续接收两个不同上下文，重新建立缓存并执行账号启动恢复后，取到较新的值。另一账号不受影响。2.4.10 的全新空缓存未主动恢复前读不到值。腾讯 [main 的补充逻辑](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/src/messaging/inbound.ts#L108-L143)会在内存未命中时再尝试从磁盘读取，不能把这点当作 2.4.10 已有行为。
- 请求均为普通文本，定向到原用户，未附加模拟工具事件。没有令牌时也确实走到请求构造，是否接受由服务端决定。

| 注入给插件的 HTTP 正文 | 被测文字路径实际结果 |
| --- | --- |
| `ret=0`，包含服务端消息 ID | 底层读到服务端 ID，插件返回给宿主的是客户端 ID |
| `ret=0`，不含消息 ID，分别带和不带令牌 | 两次都返回客户端 ID，宿主来源标识函数也取这个值 |
| 人工构造 `ret=0, errcode=45009` | 被测版本此处只检查 `ret`，仍返回客户端 ID。这个组合是诊断样例，不断言平台实际返回过 |
| `ret=-2, errmsg="prepare failed"` | 抛错。不能认为 OpenClaw 对微信拒收免疫 |
| HTTP 200 空正文 | 解析异常，不能作为成功证据 |

腾讯[协议说明](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/docs/protocol_zh_CN.md#L410-L449)对缺失令牌时服务端是否接收没有保证。[腾讯仓库问题 309](https://github.com/Tencent/openclaw-weixin/issues/309)包含实际定时推送被拒收的记录。[问题 310](https://github.com/Tencent/openclaw-weixin/issues/310)报告过成功码与手机收件不一致。[OpenClaw 问题 72551](https://github.com/openclaw/openclaw/issues/72551)也记录过任务显示成功但未收到的现象。个案不能推导固定失效时长、额度或必然的失败原因。

### 与本项目的关键差异

初查时 Chat-Codex 仅在内存保存微信回复令牌。后续提交 [bcfffa8](https://github.com/uluckyXH/Chat-Codex/commit/bcfffa8363c9e5f4fb712970e9d91f84abc66d3b) 加入[持久化缓存](../../src/channels/weixin/weixin-context-store.ts)。可信私聊在配对成功或收到新令牌时写入，发送前按原账号、收件人和配对代次恢复。[业务码校验](../../src/channels/weixin/weixin-api.ts#L397-L403)仍同时检查 `ret` 与 `errcode`。

### 微信回复令牌持久化验证

- 初次扫码登录保存机器人凭据。私聊配对保存聊天路由和收件人。微信后续下发的 `context_token` 单独存入该账号的 `accounts/<账号>/context-tokens/`，使用登录凭据与配对范围派生的密钥加密。目录权限为 `0700`，文件权限为 `0600`。此缓存没有聊天正文，登录凭据所在的整个状态目录仍需保护。
- [六项新增集成测试](../../tests/integration/weixin-context.test.ts)覆盖不等新入站就恢复、最新令牌与过期输入、权限与撤销配对、复制文件和账号隔离、登录轮换、损坏与写入失败、已运行的发送端读取更新。模拟 HTTP 检查的是请求中带了哪个令牌，没有使用真实账号投递。
- 定向回归 111 项通过，全量 918 项通过、零跳过。独立安装包 11 组检查通过。已发布的 npm 版本未变。
- 上面的早期计时实验只把到期记录写到本地收件箱。正式服务后续接入了每次触发都新开 Codex 轮次的流程，验证结果见下文。

### 真机验证需要回答的问题

使用获准的测试账号，以相近的消息量和入站间隔对比 OpenClaw 与 Chat-Codex，分时运行，避免两个客户端并发消费同一机器人。覆盖短时、数小时、隔夜、跨周、重启及中途有正常入站和完全静默的情况。记录调度时间、发送时间、上下文是否存在和年龄区间、业务码、服务端 ID 是否存在、微信聊天是否出现、系统通知是否出现。严禁记录密钥或完整令牌。设备通知关闭不能算微信服务器拒绝。没有许可时不向真实账号投递。

## 验证边界

项目构建通过，协议、调度、微信和飞书既有定向回归 141 项通过。实验脚本离线自检通过，`npm pack --dry-run --ignore-scripts` 确认实验脚本不进发布包。上述结果只覆盖已列出的模型样本、临时库、源码和模拟请求。没有评估真实用户的投递成功率。

## 定时服务实施验证

2026-12-14 在隔离临时目录中验证主分支实现。本机 CLI 为 `0.180.0`，对照参考仓库 [`f17d7446`](https://github.com/openai/codex/commit/f17d7446c4b821ac149463cef4e1b4029bb2705a)。早期自然语言实验使用过真实模型。本节的 CLI 测试使用本机回环 Responses 服务预编排的测试响应，验证协议和调度。没有向个人或群聊实际发消息。

| 命令 | 结果 | 本次覆盖 |
| --- | --- | --- |
| `npm test` | 950 项通过，零跳过 | 含计时、SQLite、权限边界、微信与飞书适配器、消息路由与 TUI |
| `npm run test:codex` | 19 个场景通过 | 本机 Codex CLI，含四条定时相关模型路径及微信重启组合场景 |
| `npm run test:package` | 12 组通过 | 打包并在临时前缀全局安装，验证 200 个运行模块、依赖、命令及安装后单次领取 |

### 本次验证的关键行为

1. [CLI 互操作测试](../../scripts/test-codex-interop.mjs)使用真实进程。新对话和隔离分流都能调用 `manage_reminder` 并取得工具返回值。纯文字提醒不暴露工具。项目检查验证只读环境并禁用继承的 MCP 服务。两者的开发者引导均为 `This is a scheduled task.`。
2. 同一个脚本让 CLI 发出三分钟后创建任务的工具调用，检查微信只收到一条创建回执，停止 Bridge，测试时钟推进 180 秒后重新打开同一状态目录。没有新入站时发起独立 CLI 轮次，截获的 `sendmessage` 包含新结果、原接收人和恢复的微信上下文。没有前台 `run_id`，模型请求没有微信令牌。
3. [计时与存储测试](../../tests/unit/reminders.test.ts)包含真实短计时器无人唤醒、日历与夏令时、同时打开两个数据库连接、过期租约、前台队列、条件检查、分页中断和明确确认补发。保存的最终结果可以独立恢复。
4. [桥接测试](../../tests/integration/reminder-bridge.test.ts)覆盖未绑定追问、忙时分流、复合请求、消息重复、换登、撤销配对、真实飞书适配器配合模拟 SDK 的确认卡片及主动新发。连续两次微信拒收后转为手动补发。模型失败只出现标明来源的诊断，不泄露原始异常或用建任务时的指令代替结果。
5. [终端交互测试](../../tests/unit/ink-tui.test.tsx)覆盖窄屏布局、长标题、确认与放弃。没有更改已发布版本号，也没有发布 npm。

### 实测发现

- 隔离线程在 `thread/start` 声明 `environments: []` 后，再在 `turn/start` 覆盖 `cwd` 会让 CLI 尝试选择未授权的本地环境。正式实现让隔离轮次继承创建时的配置。
- 空的 MCP 配置表不足以表示清除继承项。项目任务会读取有效配置、禁用已配置的服务，再通过 `mcpServerStatus/list` 校验线程的工具范围。已禁用的服务仍能出现在清单中。

### 仍需真机验证

在获准使用的测试账号上分别观察微信长时间无新入站、服务重启、微信平台回执及手机通知，验证飞书实际租户的主动发卡权限和群按钮回调。自动化结果证明本地能在正确时刻发出请求，不能据此承诺平台长期受理、通知弹出或已读。
