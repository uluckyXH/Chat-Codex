<h1 align="center">Chat-Codex</h1>

<p align="center">
在微信私聊、飞书私聊和飞书群聊里使用本机 Codex。
</p>

<p align="center">
<a href="README.en.md">English</a> ·
<a href="#飞书群聊">飞书群聊快速上手</a> ·
<a href="docs/README.md">文档索引</a> ·
<a href="docs/development-and-test.zh-CN.md">开发规范</a> ·
<a href="https://linux.do/t/topic/3353862">LINUX DO 讨论</a>
</p>

<p align="center">
<img src="https://img.shields.io/badge/Node.js-22+-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
<img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
<img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=111827" alt="React">
<img src="https://img.shields.io/badge/TUI-Ink-0ea5e9" alt="Ink TUI">
<img src="https://img.shields.io/badge/Runtime-Codex-111827" alt="Codex">
<img src="https://img.shields.io/badge/Channel-Weixin-07C160?logo=wechat&logoColor=white" alt="Weixin">
<img src="https://img.shields.io/badge/Channel-Feishu-2563EB" alt="Feishu">
<img src="https://img.shields.io/badge/License-MIT-green" alt="License">
</p>

<p align="center">
<strong>目录</strong>
</p>

<p align="center">
<a href="#项目介绍">项目介绍</a> ·
<a href="#能力概览">能力概览</a> ·
<a href="#安装使用">安装使用</a> ·
<a href="#定时任务">定时任务</a> ·
<a href="#飞书群聊">飞书群聊</a> ·
<a href="#运行数据与环境变量">运行数据与环境变量</a> ·
<a href="#技术栈">技术栈</a> ·
<a href="#开发快速开始">开发快速开始</a> ·
<a href="#开发命令">开发命令</a> ·
<a href="#技术架构">技术架构</a> ·
<a href="#聊天内命令">聊天内命令</a> ·
<a href="#文件发送">文件发送</a> ·
<a href="#文档">文档</a> ·
<a href="#许可证">许可证</a>
</p>

## 项目介绍

Chat-Codex 把微信和飞书连接到你电脑上的 Codex CLI。你可以在手机上发起任务、补充要求、回答问题和处理审批，Chat-Codex 将回复和文件发回原聊天，也能按设置发送 Codex 旁白。

在**飞书群聊**里，团队可以接力完成同一个任务。例如，一位成员上传报错截图，另一位成员补充复现步骤，管理员确认需要审批的操作。每个群有独立的 Codex 会话，成员共享群内上下文，其他群和私聊各自独立。

<p align="center">
  <img src="docs/chat-codex-tui-screenshot.png" alt="Chat-Codex 首页，左侧选择操作，右侧查看渠道、默认设置和配对进度" width="900">
  <br>
  <sub>终端首页预览，使用示例数据。<a href="#终端操作">查看常用按键</a></sub>
</p>

<details>
<summary><strong>展开查看另外 6 张终端示例图</strong></summary>

点击图片可查看原图。

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <strong>首次配置 · 浅色主题</strong><br>
      <a href="docs/chat-codex-tui-onboarding.png"><img src="docs/chat-codex-tui-onboarding.png" alt="首次配置时选择微信或飞书，右侧显示接入步骤和会话默认设置" width="430"></a>
    </td>
    <td align="center" valign="top" width="50%">
      <strong>窄屏首页 · 60 × 18</strong><br>
      <a href="docs/chat-codex-tui-compact.png"><img src="docs/chat-codex-tui-compact.png" alt="缩小窗口后，首页切换到单栏，保留渠道、绑定和配对统计" width="430"></a>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <strong>飞书群聊 · 开启接收</strong><br>
      <a href="docs/chat-codex-tui-feishu-groups.png"><img src="docs/chat-codex-tui-feishu-groups.png" alt="飞书渠道当前仅接收私聊，已选中开启群聊接收" width="430"></a>
    </td>
    <td align="center" valign="top" width="50%">
      <strong>会话搜索 · 按标题筛选</strong><br>
      <a href="docs/chat-codex-tui-session-search.png"><img src="docs/chat-codex-tui-session-search.png" alt="在商城项目群的会话列表中搜索商品，选中空结果推荐" width="430"></a>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <strong>运行日志 · 实时收发</strong><br>
      <a href="docs/chat-codex-runtime-log.png"><img src="docs/chat-codex-runtime-log.png" alt="按时间查看微信和飞书的收发消息、进度和警告" width="430"></a>
    </td>
    <td align="center" valign="top" width="50%">
      <strong>暂停回看 · 筛选群聊</strong><br>
      <a href="docs/chat-codex-tui-paused-log.png"><img src="docs/chat-codex-tui-paused-log.png" alt="筛选商城项目群的对话，右上角显示暂停期间新增的三条日志" width="430"></a>
    </td>
  </tr>
</table>

</details>

## 能力概览

| 聊天方式 | 如何使用 | 会话与权限 |
| --- | --- | --- |
| 微信私聊 | 发文字、图片或文件，按文字提示回答问题和审批 | 每位联系人单独配对 |
| 飞书私聊 | 与机器人直接对话，回复历史消息，使用审批卡片或文字命令 | 每个私聊单独配对，可管理该机器人的群聊接收开关 |
| [飞书群聊](#飞书群聊) | `@机器人` 发任务、共享附件、补充要求 | 每个群单独配对，按成员角色控制审批、文件发送和设置 |

- **会话隔离**。每个聊天可绑定一个当前会话，同一 Codex 会话只能归属一个聊天。切换聊天时，审批和文件仍发回原处。
- **任务控制**。在聊天中查看状态、停止任务、切换模型或进入计划模式。完整双向交互使用默认的 `codex app-server`，也可选择功能较少的 `codex exec --json`。
- **本机管理**。运行 `chat-codex` 打开终端界面（TUI），配置渠道、工作目录、聊天绑定和权限，查看运行日志。配对和绑定在重启后保留。

## 安装使用

从 [npm](https://www.npmjs.com/package/chat-codex) 安装 Chat-Codex，或查看 [GitHub 最新发布说明](https://github.com/uluckyXH/Chat-Codex/releases/latest)。从 `0.3.0` 起，可直接在微信和飞书设置定时任务、审批 MCP 工具调用，也可以用一条消息回答多道题。

使用 Node.js 22 或更高版本。升级前先按 `Ctrl+C` 停止旧服务，安装后确认版本并重新启动。

```bash
npm install -g chat-codex
chat-codex --version
chat-codex
```

首次启动前，需要先准备本机 Codex CLI。Chat-Codex 通过本机 `codex` CLI 启动 `codex app-server` 或 `codex exec` 子进程来接入 Codex；只安装 Codex 桌面 App 不等于已满足这个前置要求。

Codex CLI 官方安装指引：<https://developers.openai.com/codex/quickstart>

方式一：npm，适合已安装 Node.js 的 macOS、Linux 和 Windows 用户。

```bash
npm install -g @openai/codex
codex
```

方式二：Homebrew，适合已安装 Homebrew 的 macOS 或 Linux 用户。

```bash
brew install codex
codex
```

安装后确认命令可用：

```bash
codex --version
codex
```

Windows 用户如果 PowerShell 里 `codex --version` 正常，但 Chat-Codex 首页显示 Codex CLI 不可用或报 `spawn codex ENOENT`，请参考 [Windows Codex CLI 排障指南](docs/windows-codex-cli-troubleshooting.zh-CN.md)。

### 终端操作

首次启动按 `w` 扫码添加微信，或按 `f` 逐步填写飞书机器人凭证。配置好渠道后，在首页选中「启动服务」，按 `Enter` 核对配置，再按一次启动。需要帮助时按 `?`。

| 想做什么 | 在哪里操作 |
| --- | --- |
| 查看已启用的渠道或开启飞书群聊 | 首页按 `c`，选中机器人按 `Enter`，再按 `g` 查看确认提示 |
| 查找聊天、配对记录或历史会话 | 首页按 `b` 管理绑定或按 `t` 查看配对。在列表中按 `/` 搜索，`Enter` 结束输入，`Esc` 清除搜索 |
| 排查异常 | 运行时按 `4` 看警告和错误，按 `/` 搜索来源或正文，按 `1` 回到全部分类 |
| 回看日志 | `Space` 暂停显示，`↑↓` 滚动，`End` 回到实时日志。暂停期间仍会收发消息 |
| 查看配置或停止服务 | 运行时按 `i` 查看详情，`Esc` 返回日志，`Ctrl+C` 停止服务 |

[终端操作指南](docs/tui-guide.zh-CN.md)还介绍了会话翻页、配对管理和窄窗口操作。

### 私聊首次配对

Chat-Codex 对真实微信/飞书聊天默认启用配对保护。第一次从某个微信联系人或飞书私聊使用时，聊天里会收到配对提示；请回到运行 `chat-codex` 的终端/TUI 查看配对码，然后在原聊天里发送：

```text
/pair <配对码>
```

配对成功后，该聊天会被记为可信聊天，重启后仍可继续使用。微信联系人、飞书私聊和飞书群聊分别配对一次。

## 定时任务

> 定时任务需要默认的 `codex app-server` 和支持 `node:sqlite` 的 Node.js。建议使用 Node.js 22.13 或更高版本。本机验证使用 Codex CLI 0.180.0。

> **从 0.3.1 起**，一条消息可以安排或修改多个任务，也可以连续调整同一项。首页按 `m` 就能[管理定时任务](docs/tui-guide.zh-CN.md#管理定时任务)，查看完整提示词、下次执行时间和历史记录。

在已配对的微信或飞书私聊里直接说「我去泡茶，三分钟后叫我回来」「两个半小时后提醒我取快递」或「每周二上午九点提醒我交周报」。还可以接着说「刚才那个改到十点」「这周先跳过」。设置或修改后，**Chat-Codex 先单独发操作回执，Codex 的回答随后另发**。微信发文字，飞书优先发带按钮的卡片。操作失败会单独提示，静默模式也能收到。请核对回执里的时间和时区，默认使用运行服务的电脑所在时区。

例如「把周报提醒改到周三十点，内容改成带上数据，再加一条下午两点的开会提醒」。每一步独立保存并返回结果。中途一项失败时，前面已完成的操作仍然有效。只改内容会保留原来的时间和暂停状态。

创建、修改、改期、延后、暂停、恢复、跳过、取消和撤销都直接生效。引用消息时，只按你本次明确说出的需求操作。同一人相同时间、内容和规则的任务会沿用原计划，时间不同的提醒各自执行。

消息直接交给当前绑定的 Codex 会话，普通聊天不增加定时任务判断轮次。自然语言查询由同一会话读完记录后回答。主动发送 `/timer` 才打开管理菜单。

- **新会话**在创建时注册 `manage_reminder`。已注册的会话恢复后继续使用原生工具。
- **旧会话**使用 `chat-codex timer` 命令。首次符合条件的普通文字末尾会附加一次简短英文说明。重启、切回或压缩不会自动重发。确有需要时发 `/timer guide` 重置该会话的引导标记。
- **从源码运行**时，`npm run chat-codex` 先编译项目，再给自己启动的 Codex 提供同版本的命令。无需更新全局安装，不改用户 Codex 配置，不安装 Skill 或 MCP。数据命令只接受当前授权的 Codex 工具调用。本机只读沙箱可能无法连接服务，此时可在聊天中用 `/timer` 管理已有任务。
- **连续发消息**时，同一用户可以在 Codex 处理上一件事时补充「15 分钟后提醒我取件」。相对时间从 Chat-Codex 收到这条补充消息时起算。
- **到点**时，任务会进入原聊天当前绑定的会话。设置时绑定 A，执行前换到 B，任务就由 B 处理。若 B 正在工作，会直接提交为补充消息。多个任务按顺序逐条提交，不等前一条回答。每条输入带原定时间、实际提交时间、星期和时区。共用一个轮次时，Codex 可能一次回答多项，最终答复只发一次。

| 想做什么 | 如何操作 |
| --- | --- |
| 查看或修改 | 直接说需求，或发 `/timer` 看列表。`/timer show 1` 查看第一项详情和记录 |
| 暂停、恢复、跳过、取消 | 用最近列表里的序号发送 `/timer pause 1`、`/timer resume 1`、`/timer skip 1` 或 `/timer cancel 1`。取消后 5 分钟内可按提示撤销 |
| 私聊设置联网查询或项目检查 | 直接说「每周二九点看看这个项目有没有新提交，有变化再告诉我」。之后可以直接说「改到周三下午两点」 |
| 执行时的权限 | 沿用绑定会话的模型、权限和审批设置。切换到其他项目时停止执行并提示，旧项目任务若超出原只读授权会暂停 |
| 飞书群定时任务 | 管理员或超管在已配对群里发 `@机器人 三分钟后提醒全群开会` 或 `@机器人 每周二九点检查项目变更并在本群汇报`。明确的新任务直接生效，结果只发回本群。私人提醒请发私聊 |
| 核对漏发 | 发 `/timer` 查看最近一次结果。手动发送 `/timer retry 编号` 会立即补发未确认的内容。送达未知时可能重复，请先核对手机 |
| 本机管理 | 首页按 `m`，运行日志页按 `t`。用 `/` 搜索，`Enter` 看详情，`h` 看执行记录。[查看终端操作指南](docs/tui-guide.zh-CN.md#管理定时任务) |
| 快捷操作 | `p` 暂停或恢复，`s` 跳过一次循环，`x` 取消，5 分钟内按 `u` 撤销取消。`f` 只补发未确认的内容。服务未启动时补发会先排队 |

**请保持电脑唤醒、服务运行、渠道在线。** 关闭 Chat-Codex 或电脑休眠期间，定时服务无法执行任务。重启或检测到恢复后，错过的任务不补执行，Chat-Codex 会向原聊天发送错过提示。单次任务到此结束。循环任务按原周期继续，同一任务一次错过多次只提示一条。间隔可用正整数秒，每次执行会消耗模型额度。

设置成功时，微信用文字框列出当地日期、星期、时间、频率和时区，飞书优先使用绿色卡片。到点执行成功后，正文只发 Codex 的实际答复。飞书的「知道了」标记已读，「延后 10 分钟」会再执行一次，保留原循环计划。「暂停」停止后续循环，可用 `/timer` 恢复。微信静默模式也能收到结果和异常提示。实际收到答复还需等待模型和网络，平台受理不代表手机已收到通知。

每次正常触发，终端只显示一条「定时」记录。「当前会话」和排查号仅供本机定位，下面带竖线的内容是提交给 Codex 的输入。旁白、审批和发送记录照常显示。“已投递到当前轮次”表示 Codex 接收了补充消息。用 `logs --timer` 核对执行阶段、发送正文和每页的平台回执。源码用户可在项目目录另开终端查询。

```bash
node dist/src/cli.js logs --timer
# 将示例任务编号或排查号换成终端显示的值
node dist/src/cli.js logs --timer T-1a2b3c4d5e
node dist/src/cli.js logs --trace b64e130caf --text
# 分享排查信息时隐藏正文
node dist/src/cli.js logs --timer --no-text
```

详见[定时任务的设计和限制](docs/reminders/README.md)与[验证记录](reports/tests/bound-reminder-session.zh-CN.md)。

## 飞书群聊

**每个飞书机器人默认关闭群聊接收。** 从本机开启时，无需先配对私聊。

1. **开启接收**。在本机「管理渠道」中找到飞书机器人，进入渠道详情，选择「开启群聊接收」，然后启动服务。服务已运行时，也可以在与该机器人**已配对的私聊**中发送 `/group on`。
2. **配对目标群**。把机器人加入群聊，在群里发 `@机器人 你好`，从运行 Chat-Codex 的本机终端查看配对码。由预定的群负责人在原群发送 `@机器人 /pair <配对码>`。**首次完成配对的人会成为该群在 Chat-Codex 中的超级管理员。**
3. **登记名称**。每位要使用机器人的成员（包括超管）各自发送一次 `@机器人 /name 小明`，换成自己的展示名。权限按飞书 Open ID 判断。
4. **开始协作**。在群里发 `@机器人 请检查这个项目的测试失败原因，先给出方案`。其他已登记成员可继续 `@机器人` 补充信息，或回复某条旧消息并 @机器人 指明要参考的内容。

示例中的 `@机器人` 要在飞书里实际选中机器人。**每条群消息、文字命令和附件都要单独 @机器人**，只发 `@所有人` 不会触发。用 `@机器人 /help` 查看本人可用的群命令。

| 谁可以操作 | 常用操作 |
| --- | --- |
| 已登记成员 | 提问、共享图片和文件、补充任务、回答问题，用 `/whoami` 查看身份 |
| 管理员和超管 | 用 `/status`、`/stop` 查看和停止群任务，用 `/timer` 管理自己在本群设置的定时任务，用 `/sendfile` 请求交付文件，用 `/group policy` 查看审批策略 |
| 仅超管 | 用 `/group admin add @成员` 指定管理员，调整审批策略、模型、权限和计划模式 |

- **任务审批**。默认由管理员或超管用 `@机器人 /OK <编号>`、`@机器人 /NO <编号>` 处理单次审批。超管可将单次审批开放给普通成员。群内不支持 `/P`。
- **权限变更**。添加管理员、调整审批策略等操作，需要发起人在 60 秒内发送 `@机器人 /group confirm <确认码>`。
- **会话绑定**。群内不开放 `/new`、`/resume`、`/use`、`/sessions`。需要指定已有会话或工作目录时，在本机「聊天绑定」中设置。

要停止接收该机器人的所有群消息，在已配对的飞书私聊中发送 `/group off`，或在本机关闭群聊接收。已有配对、权限和绑定会保留。更多操作见[飞书群聊使用说明](docs/feishu-group-chat-guide.zh-CN.md)。

## 运行数据与环境变量

默认情况下，开发版和 npm 全局安装版都会把运行数据写到当前系统用户目录下，不随启动目录变化。

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 状态根目录 | `~/.chat-codex/state/` | 保存 Bridge 配置、route/session 绑定、渠道账号状态和本机凭证。 |
| 定时任务 | `~/.chat-codex/state/bridge/reminders.sqlite` | 本地保存任务指令、原聊天标识、运行状态、最终结果与分段回执。运行记录默认保留 30 天。请妥善保护该文件。 |
| 上传目录 | `~/.chat-codex/uploads/` | 保存微信/飞书收到的图片和文件，再以本地路径投递给 Codex。 |
| 运行日志 | `~/.chat-codex/logs/` | 记录启动、任务、渠道回执及异常退出。默认按 7 天、100 MiB 清理旧日志。 |
| 定时正文 | `~/.chat-codex/logs/timer-messages/` | 默认单独保存实际定时输入和渠道发送页。文件含明文，请勿直接分享。 |
| `CHAT_CODEX_TIMER_LOG_TEXT` | 默认开启 | 设为 `0` 并重启可停止新增正文日志。已有文件、终端显示和执行所需的任务库不受影响。 |
| `CHAT_CODEX_LOG_DIR` | 未设置 | 覆盖诊断日志和定时正文日志的根目录。 |
| `CHAT_CODEX_FEISHU_QUESTION_CARDS` | 未设置 | 设为 `0` 并重启可关闭飞书问答和操作卡片，保留审批卡片和文字命令。 |
| `CHAT_CODEX_BIN` | 未设置 | 覆盖 Codex CLI 可执行文件路径；主要用于 Windows Codex CLI 路径排障。 |
| `CHAT_CODEX_STATE_DIR` | 未设置 | 覆盖状态根目录；相对路径按启动 `chat-codex` 时的工作目录解析。 |
| `CHAT_CODEX_UPLOAD_DIR` | 未设置 | 覆盖上传目录；相对路径按启动 `chat-codex` 时的工作目录解析。 |

旧版本曾默认写入启动目录下的 `state/` 和 `.chat-codex-uploads/`。升级后如果需要读取旧数据，可以把旧 `state/` 移到 `~/.chat-codex/state/`，或临时设置 `CHAT_CODEX_STATE_DIR=/old/start/dir/state`。

### 查看上次运行

安装后可直接查看最近一次运行和指定消息的投递记录。以下命令不会连接聊天渠道。

```bash
chat-codex logs --last
chat-codex logs --timer
chat-codex logs --path
chat-codex logs --tail 100
# 将示例编号换成聊天中收到的排查编号
chat-codex logs --trace c0de89a012
```

常规运行与崩溃日志只记录诊断信息，不保存聊天正文。定时正文文件会遮盖部分常见凭据，但内容仍可能敏感。`--last`、`--tail` 和 `--trace` 默认隐藏正文，需要时加 `--text`。旧版本没有记录的正文不会回填。强制结束、断电或磁盘不可写时可能缺少最后几条记录。没有正常结束记录时请结合最后一条事件排查。

## 技术栈

| 模块 | 技术 |
| --- | --- |
| Runtime | Node.js 22+ |
| 语言 | TypeScript / ESM |
| TUI | Ink + React |
| Codex 接入 | Codex app-server，`codex exec --json` fallback |
| 微信渠道 | `@tencent-weixin/openclaw-weixin` 通讯能力适配 |
| 飞书渠道 | `@larksuiteoapi/node-sdk` + WebSocket |
| 状态 | 本地 JSON 文件 |
| 测试 | Node.js test runner |

## 开发快速开始

```bash
git clone https://github.com/uluckyXH/Chat-Codex.git
cd Chat-Codex
npm ci
npm run chat-codex
```

`npm run chat-codex` 会先编译再启动当前源码。切换版本前先停止旧服务，避免两个进程同时接收同一机器人的消息。

## 开发命令

| 命令 | 用途 |
| --- | --- |
| `npm run build` | 编译 TypeScript 到 `dist/` |
| `npm test` | 构建并运行全部单元测试和集成测试 |
| `npm run test:unit` | 运行单元测试 |
| `npm run test:integration` | 运行集成测试 |
| `npm run chat-codex` | 启动开发版 Chat-Codex TUI |
| `npm run test:codex` | 用实装 Codex CLI、临时用户目录及本机回环模拟服务测试首轮、恢复、微信静默和旁白投递、阻塞题和异步题。 |
| `npm run cli:chat-codex` | `chat-codex` 的等价开发入口 |
| `chat-codex --version` | 查看已安装 Chat-Codex 版本 |
| `chat-codex version` | 查看 Chat-Codex 和 Node.js 版本 |
| `npm run cli:mock` | Mock 通道闭环验证 |
| `npm run cli:terminal:mock` | 终端通道 + MockCodex |
| `npm run cli:terminal:codex` | 终端通道 + 真实 Codex |
| `npm run cli:weixin:status` | 微信辅助状态检查 |
| `npm run cli:weixin:login` | 微信辅助扫码登录 |
| `npm run cli:feishu:status` | 飞书辅助凭证和机器人身份检查 |

## 技术架构

```text
聊天用户
  |
  v
WeixinAdapter / FeishuAdapter
  |
  | ChannelMessage / ChannelTarget
  v
ChannelRegistry
  |
  v
Bridge Core
  |-- Command Router
  |-- Route Queue
  |-- ApprovalManager
  |-- SessionBindings
  |-- TurnScheduler
  |
  v
CodexAdapter
  |-- AppServerCodexAdapter（默认）
  |-- ExecCodexAdapter（回退）
  |
  v
Codex CLI / Codex app-server
```

核心边界：

- Codex 侧只通过 `CodexAdapter` 交互。
- 渠道侧只通过 `ChannelAdapter` 交互。
- Bridge Core 只负责通用路由、队列、session 绑定、审批、权限和 Codex turn 调度。
- 登录、平台 token、游标、限流、重试、typing、媒体上传等都属于具体渠道 adapter。
- 不同渠道的投递差异通过 `ChannelCapabilities` 和 `ChannelDeliveryPolicy` 表达。

统一 route key：

```text
<channelId>:<accountId>:<conversationKind>:<conversationId>
```

同一个 route 的普通消息串行处理；不同 route 可以并行运行不同 Codex session。一个 Codex session 只能属于一个 route。

## 聊天内命令

下方命令表适用于**微信和飞书私聊**。飞书群聊按角色开放命令，见[群聊权限与示例](#飞书群聊)。

### 回答 Codex 的问题

完整双向交互需要默认的 `codex app-server` 模式。微信和飞书私聊里，看到「按题序回复数字」时，每题选一项，一条消息答完。下面这组题回复 `1 2`、`1，2` 或 `１、２` 都是选「文字」和「英文」。`12` 不会拆成两题。

```text
╭─【Chat-Codex 提示】
│ 可选问答 · 任务继续执行
╰────────────

❶ 格式？
1. 文字
2. 表格

❷ 语言？
1. 中文
2. 英文
3. 双语

💡 按题序回复数字，例如 1 2，也可用逗号或顿号分隔。
也可每行写一个选项，不答的那行写「跳过」。
```

- **可选问答**不暂停任务。单选可回 `2` 或唯一匹配的选项文字，如「表格」。若有多组问题或刚答完上一组，按提示引用原消息。
- **单道文字题**直接发答案，如 `剩余 42%` 或 `2027`。不想回答时，按提示回「跳过」。`/q` 可查看题干和进度。
- **多道文字题或混合题**每题一行，全部写完再发送一次。选择题写序号，文字题直接写，不答的那行写「跳过」。例如第一题选第 2 项，第二题填「给研发团队」，发下面这条消息即可。

```text
2
给研发团队
```

- **飞书表单**允许自填时可直接输入。选「其他」需要说明时，卡片会提示必填。漏填时按提示补齐对应题目，再点提交。开始用文字逐题回答后，发 `/q` 继续，之前的答案会保留。
- **等待回答**表示任务暂停。私聊按提示直接回数字或文字，例如 `2 1 3`。旧命令 `/a 2 1 3`、逐题 `/a2` 和跳过当前题 `/a0` 仍可用。超时只提交已答内容。若提示结果待核实，请先查看本机 Codex。
- **特殊输入**　选「其他」时可按提示写 `3 你的建议`。选项本身叫「跳过」时用序号选它。文字题答案以斜杠开头时用 `/a1 /路径`。
- **重看和指定题组**可用 `/q` 查看待答列表，`/q Q编号` 查看完整题干。用 `/a@Q编号 2 1 3` 指定整组，用 `/q Q编号 2 文本 2027` 给第二题填数字。用消息中实际显示的编号替换 `Q编号`。
- 飞书需要订阅 `card.action.trigger` 才能处理点击。按钮失效或未配置回调时，用 `/q` 查看文字题目。群里用文字回答需要 @机器人。审批和普通答题分别处理，强制人工审批仅允许单次决定。

### 暂存附件与会话选择

单独发送图片或文件后，再发一句说明，或用带任务内容的 `/plan`、`/code`、`/sendfile`。微信连续发图时第一次立即提醒，随后两秒合并重复提醒。用 `/status` 看暂存数量，一次最多 5 个。

微信只从公网地址下载附件和远程媒体。单次下载默认最多 100 MiB，需要更大文件时可在启动前设置 `CHAT_CODEX_WEIXIN_MEDIA_MAX_MIB=200`。这项设置不限制 `/sendfile` 发送本地文件。

若图片已明确关联一道可选文字题，直接回说明或用 `/a1 见图`，图文会一起提交。回「跳过」或 `/a0` 不发图，也不会带到下一条任务。只清图片、保留题目用 `/cancel`。如果同时开了菜单，请看回执确认取消了哪一步。

用 `/sessions` 浏览时，普通消息仍发到当前会话。发 `/use 1` 切换到所看页面的第一项。用 `/resume` 进入选择时，还可以直接回 `1`。切换成功后清空旧会话的暂存附件，失败时保留。选择期间单发图片会退出菜单并暂存，图文一起发会先提示选好会话再重发。

### 长回复和补发

长文自动分段。预计超过八段并且允许发文件时，最终答复改用一个 Markdown 文件。收到失败编号后，原操作者在原聊天和会话中用 `/retry <编号>` 补发未完成部分。送达情况不明时先核对手机上的消息，确实需要再发才用 `/retry <编号> 确认`。补发不会再次执行 Codex。回复只在内存保留最多 30 分钟，每个聊天最多 3 份，重启失效。

使用默认本地存储时，每个微信账号都有独立的加密收件记录。重启只恢复可以确认原会话归属、未派发的普通消息。已经交给 Bridge 的任务不会自动重跑，命令、审批、数字答题和缺少稳定消息 ID 的输入需要重新确认。

### 微信和飞书的旁白设置

**微信默认静默，飞书默认只发旁白。** 旁白是 Codex 主动写给你的进展说明，例如「我已经定位到问题，正在跑回归测试」。分析摘要、计划步骤更新、搜索、文件变更、命令和工具调用进度只在本机查看。两边都不额外发送固定的任务开始提示。

| 在聊天里发送 | 效果 |
| --- | --- |
| `/progress` | 查看当前模式和渠道默认值 |
| `/progress silent` | 关闭常规旁白。计划模式仍保留低频旁白 |
| `/progress brief` | 只发送完整旁白，短时间内连续产生的旁白会合并 |
| `/progress realtime` | 仅飞书，每条完整旁白单独发送 |
| `/progress default` | 仅微信，清除当前聊天的覆盖设置 |

警告、报错、审批、问答、计划结果和最终回复独立投递。若一轮正常结束时只有旁白，没有最终答案，最后一条未送达的旁白会作为结果补发。

微信旁白通过普通文字发送，仍受平台限制。设置按聊天保存，重启后保留。可用 `CHAT_CODEX_WEIXIN_PROGRESS=brief` 为没有单独设置的聊天开启旁白。飞书设置在本次服务运行期间生效，群聊由超级管理员设置。详见[渠道旁白投递说明](docs/chat-commentary.zh-CN.md)。

已配对的微信私聊收到新消息时，会将微信下发的最新 `context_token` 加密缓存在该账号的 `accounts/<账号>/context-tokens/`。默认位于 `~/.chat-codex/state/channels/weixin/<渠道实例>/` 下，跟随渠道状态目录配置。重启后按原账号、配对和收件人恢复。此缓存不保存消息正文或 Codex 对话历史。

升级后收到第一条带令牌的微信消息才会建立缓存。也可发 `/fff` 静默刷新，不触发 Codex 或重发旧消息。撤销配对会清除对应聊天的缓存，重新扫码换凭据后旧缓存失效。请保护整个状态目录，其中也保存着登录凭据。

### 审批提示

**微信一次展示一项审批。** 看清当前操作后单独发 `/ok` 允许一次，或发 `/no` 拒绝或取消。看到下一条审批提示后再回复。通常无需引用或编号。`/status` 显示当前项和排队数量，`/status full` 可重看详情。若提示结果不明，先在本机核实。

**飞书每项审批一张卡。** 可按任意顺序点击。文字回复可以引用对应消息，多项并存时也可复制完整命令。文字审批后会尝试更新原卡，过期按钮无法重复批准。仅在提示「尚未发出」时重试，结果未知时先在本机核实。

**MCP 工具审批**会显示服务和工具名。微信单独回复 `/ok` 允许本次调用，或 `/no` 拒绝。飞书可以直接点卡片。只有 Codex 明确提供会话授权时，私聊才支持 `/p`。飞书群按现有群审批权限处理，只能单次授权。审批提示不展示参数值，无法确定操作内容时请先拒绝并核对。需要填写的表单、网页授权和设备验证仍需在本机处理。详见 [MCP 工具审批](docs/mcp-tool-approvals.zh-CN.md)。

网络审批会列出目标主机、协议和 Codex 提供的端口。命令需要额外权限时，也会列出网络权限和文件访问范围。若无法识别网络目标或额外权限，请在本机核实，聊天里只保留可用的拒绝或取消操作。

飞书卡片的按钮和文字提示跟随本次请求。**拒绝**允许 Codex 继续处理任务，**取消并中止任务**会结束当前轮。若两者都有，`/NO` 对应拒绝。若只有取消，`/NO` 会中止当前轮。群聊只允许单次审批。

### 私聊命令速查

`/help` 按常用操作、问答审批、进度设置、会话目标和渠道排查分组。`/status` 优先展示运行耗时、排队情况和待办，`/status full` 展开会话 ID、工作目录和用量明细。微信使用分区文字，飞书私聊可以在卡片中查看状态、刷新和切换详情。群聊帮助按发送人的角色显示可用操作。

| 命令 | 用途 |
| --- | --- |
| `/help` | 查看当前渠道可用命令 |
| `/group on` / `/group off` | 在已配对的飞书私聊里开启或关闭该机器人的群聊接收 |
| `/q` / `/q Q编号` | 查看待答问题或指定题组 |
| `/retry <编号>` | 补发原会话中未完成的回复 |
| `/new` | 为当前聊天 route 创建新的 Codex session |
| `/new chat 任务内容` | 新建对话并执行第一条任务，可在同一条消息附图 |
| `/resume [session\|编号]` | 恢复并绑定已有 Codex session |
| `/use [session\|编号]` | 切换当前 route 的 active session |
| `/sessions` | 查看当前 route 拥有或绑定过的 session |
| `/sessions all` | 查看本机可发现的 Codex 历史 session |
| `/session <id>` | 查看指定 Codex session 详情，不切换绑定 |
| `/status` / `/status full` | 查看任务概览或完整会话、用量和诊断信息 |
| `/whoami` | 查看当前 channel、route、sender 和 conversation 信息 |
| `/timer` | 查看[定时任务](#定时任务)和最近结果，支持直接用自然语言管理 |
| `/debug` | 查看调试状态 |
| `/stop` | 停止当前 route 正在运行的 Codex turn |
| `/cancel` | 取消压缩确认、退出会话选择或清除暂存附件，按回执查看剩余待办 |
| `/OK` | 仅批准当前展示的明确请求。微信按顺序逐项审批 |
| `/P` | 仅在服务端允许时按本会话批准。群聊、强制人工确认和终端输入不能使用 |
| `/NO` | 拒绝所指请求。若提示为取消，会中止当前轮 |
| `/permission` | 查看权限和作用范围。任务结束后可切换，未绑定时会影响后续新会话 |
| `/permission approval` | 切回审批模式 |
| `/permission auto confirm` | 切到自动审阅审批模式，也可用 `/permission approve-for-me confirm` |
| `/permission full confirm` | 切到完全权限 |
| `/plan` / `/plan <任务>` | 进入计划模式，或以计划模式处理任务；计划模式默认低频展示 Codex 旁白 |
| `/code` / `/code <任务>` | 切回执行模式，或以执行模式处理任务 |
| `/goal [目标]` | 查看或设置实验 Goal |
| `/goal pause` / `/goal resume` / `/goal clear` | 管理实验 Goal 状态 |
| `/model` | 查看可用模型 |
| `/model <模型或编号> [effort]` | 先用 `/model` 查看列表再按编号切换，或直接指定名称。隐藏模型用 `/model all` 查看，再发 `/model all 1` 选择第一项 |
| `/model effort <effort>` | 只切换 reasoning effort |
| `/model default` | 清除当前 session 的模型覆盖 |
| `/sendfile <任务>` | 允许 Codex 本轮声明并发送文件 |
| `/compact` | 压缩当前 session 的历史上下文，需 `/compact confirm` 确认 |
| `/progress` | 查看进度模式。微信默认 `silent`，飞书默认 `brief`。按需开启纯旁白 |
| `/fff` | 微信专用静默刷新，不进入 Codex，不发送回复 |

## 文件发送

普通回复里的本地路径、Markdown 图片和 `file://` 不会自动发送文件，只会当文本展示。

需要让 Codex 本轮生成并发送文件时，发送：

```text
/sendfile <任务内容>
```

Bridge 只解析 Codex 最终回复末尾的内部协议行：

```text
BRIDGE_SEND_FILE: /absolute/path/to/file
```

每轮最多发送 3 个文件。协议行不会展示给聊天用户。微信和飞书当前都支持图片/文件发送。

## 文档

- [飞书群聊使用说明](docs/feishu-group-chat-guide.zh-CN.md)
- [新版交互、诊断和验证结果](reports/tests/2026-12-12-adaptation-implementation.md)
- [docs/README.md](docs/README.md)：文档索引和推荐阅读顺序。
- [docs/requirements.zh-CN.md](docs/requirements.zh-CN.md)：需求、边界和命令要求。
- [docs/technical-design.zh-CN.md](docs/technical-design.zh-CN.md)：技术设计和架构说明。
- [docs/channel-delivery-policy.zh-CN.md](docs/channel-delivery-policy.zh-CN.md)：渠道投递策略。
- [docs/inbound-media-design.zh-CN.md](docs/inbound-media-design.zh-CN.md)：入站图片和文件、pending media、结构化 Codex 输入。
- [docs/multi-channel-design.zh-CN.md](docs/multi-channel-design.zh-CN.md)：多渠道 route/session 绑定和并发设计。
- [docs/local-state-persistence.zh-CN.md](docs/local-state-persistence.zh-CN.md)：本地文件持久化和 session owner 约束。
- [docs/ink-tui-interaction-design.zh-CN.md](docs/ink-tui-interaction-design.zh-CN.md)：TUI 交互设计。
- [docs/development-and-test.zh-CN.md](docs/development-and-test.zh-CN.md)：开发与测试规范。
- [reports/tests/](reports/tests/)：中文测试报告。

## 许可证

本项目使用 [MIT License](LICENSE)。

作者：小黄 and Codex
