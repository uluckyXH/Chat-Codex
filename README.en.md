<h1 align="center">Chat-Codex</h1>

<p align="center">
Use your local Codex CLI in Weixin DMs, Feishu DMs, and Feishu group chats.
</p>

<p align="center">
<a href="README.md">简体中文</a> ·
<a href="#feishu-group-chats">Set up a Feishu group</a> ·
<a href="docs/README.md">Docs</a> ·
<a href="docs/development-and-test.zh-CN.md">Development Guide</a> ·
<a href="https://linux.do/t/topic/3353862">LINUX DO Discussion</a>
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
<strong>Contents</strong>
</p>

<p align="center">
<a href="#overview">Overview</a> ·
<a href="#capabilities">Capabilities</a> ·
<a href="#installation">Installation</a> ·
<a href="#feishu-group-chats">Feishu Group Chats</a> ·
<a href="#checking-the-last-run">Logs</a> ·
<a href="#tech-stack">Tech Stack</a> ·
<a href="#development-quick-start">Quick Start</a> ·
<a href="#development-commands">Commands</a> ·
<a href="#architecture">Architecture</a> ·
<a href="#chat-commands">Chat Commands</a> ·
<a href="#file-sending">File Sending</a> ·
<a href="#documentation">Docs</a> ·
<a href="#license">License</a>
</p>

## Overview

Chat-Codex connects Weixin and Feishu to the Codex CLI on your computer. Start a task from your phone, add instructions, answer questions, and review approvals. Replies, files and optional Codex commentary return to the chat where you started the task.

In a **Feishu group**, one teammate can upload a screenshot, another can add steps to reproduce the issue, and an admin can review the requested action. Members share the group's Codex session. Other groups and direct messages keep their own context.

<p align="center">
  <img src="docs/chat-codex-tui-screenshot.png" alt="Chat-Codex launcher with channel status, defaults and pairing counts" width="900">
  <br>
  <sub>Terminal preview with sample data. <a href="#terminal-controls">See keyboard controls</a>.</sub>
</p>

<details>
<summary><strong>Explore six more terminal views (sample data)</strong></summary>

Select an image to open it at full size.

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <strong>First launch · Light theme</strong><br>
      <a href="docs/chat-codex-tui-onboarding.png"><img src="docs/chat-codex-tui-onboarding.png" alt="Weixin and Feishu setup options alongside the first three steps and session defaults" width="430"></a>
    </td>
    <td align="center" valign="top" width="50%">
      <strong>Compact home · 60 × 18</strong><br>
      <a href="docs/chat-codex-tui-compact.png"><img src="docs/chat-codex-tui-compact.png" alt="Single-column home with channel, binding and pairing counts" width="430"></a>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <strong>Feishu · Enable groups</strong><br>
      <a href="docs/chat-codex-tui-feishu-groups.png"><img src="docs/chat-codex-tui-feishu-groups.png" alt="A DM-only Feishu bot with the option to enable group messages selected" width="430"></a>
    </td>
    <td align="center" valign="top" width="50%">
      <strong>Sessions · Search by title</strong><br>
      <a href="docs/chat-codex-tui-session-search.png"><img src="docs/chat-codex-tui-session-search.png" alt="Nine matching Codex sessions with the third result selected" width="430"></a>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <strong>Live log · Weixin and Feishu</strong><br>
      <a href="docs/chat-codex-runtime-log.png"><img src="docs/chat-codex-runtime-log.png" alt="Incoming messages, replies, progress and warnings in chronological order" width="430"></a>
    </td>
    <td align="center" valign="top" width="50%">
      <strong>Paused log · Filter by group</strong><br>
      <a href="docs/chat-codex-tui-paused-log.png"><img src="docs/chat-codex-tui-paused-log.png" alt="Four group messages stay in view while three new log entries arrive" width="430"></a>
    </td>
  </tr>
</table>

</details>

## Capabilities

| Chat | What you can do | Pairing and permissions |
| --- | --- | --- |
| Weixin DM | Send text, images, and files. Answer prompts and review approvals by text. | Pair each contact separately. |
| Feishu DM | Chat with the bot, reply to earlier messages, and use approval cards or text commands. | Pair each DM separately. A paired DM can toggle group reception for that bot. |
| [Feishu group](#feishu-group-chats) | Mention the bot to start a task, share attachments, or add instructions. | Pair each group separately. Roles control approvals, file delivery, and settings. |

- **Session isolation.** Each chat has one active session. A Codex session can belong to only one chat.
- **Task controls.** Check status, stop a task, change models, or enter plan mode. The default `codex app-server` adapter supports two-way interactions. The optional `codex exec --json` adapter has fewer interactive features.
- **Local management.** Run `chat-codex` to manage channels, working directories, session bindings, and permissions in the terminal UI. Pairing and bindings persist across restarts.

## Installation

Install Chat-Codex from [npm](https://www.npmjs.com/package/chat-codex) or read the [latest release notes](https://github.com/uluckyXH/Chat-Codex/releases/latest). Starting with `0.3.0`, you can schedule tasks, approve MCP tool calls and answer several questions in one message from Weixin or Feishu.

Use Node.js 22 or later. Before upgrading, press `Ctrl+C` to stop the running service. Then install, check the version and start Chat-Codex.

```bash
npm install -g chat-codex
chat-codex --version
chat-codex
```

Before first launch, set up the local Codex CLI. Chat-Codex talks to Codex by launching the local `codex` CLI as a child process, using either `codex app-server` or `codex exec`. Installing only the Codex desktop app does not necessarily make the `codex` command available.

Official Codex CLI setup guide: <https://developers.openai.com/codex/quickstart>

Option 1: npm, suitable for macOS, Linux, and Windows users who already have Node.js installed.

```bash
npm install -g @openai/codex
codex
```

Option 2: Homebrew, suitable for macOS or Linux users who already have Homebrew installed.

```bash
brew install codex
codex
```

After installation, verify the command is available:

```bash
codex --version
codex
```

### Terminal controls

On first launch, press `w` to sign in to Weixin with a QR code or `f` to enter your Feishu bot credentials. Once a channel is ready, select **Start service** (启动服务). Press `Enter` to review your settings and again to start. Press `?` for help.

| Task | Controls |
| --- | --- |
| Check channels or enable Feishu groups | From home, press `c`, select a bot, press `Enter` and then `g` to review the change |
| Find a chat, pairing or session | Press `b` for bindings or `t` for pairings. Press `/` in a list to search, `Enter` to finish typing and `Esc` to clear the search |
| Find an error | In the runtime log, press `4` for warnings and errors, `/` to search by source or message, and `1` for all categories |
| Read earlier messages | `Space` pauses the display, `↑↓` scrolls, and `End` returns to live logs. Messages keep flowing while the display is paused |
| Check settings or stop the service | Press `i` for service details, `Esc` to return to logs and `Ctrl+C` to stop the service |

### Pairing a direct message

Chat-Codex enables pairing protection for real Weixin and Feishu chats by default. When a Weixin contact or Feishu private chat uses it for the first time, the chat receives a pairing prompt. Go back to the terminal/TUI running `chat-codex`, copy the pairing code, then send this in the original chat:

```text
/pair <code>
```

The pairing survives restarts. Pair each Weixin contact, Feishu DM, and Feishu group separately.

## Scheduled tasks

Scheduled tasks require the default `codex app-server` adapter and a Node.js build with `node:sqlite`. Node 22.13 or later is recommended. Local protocol checks use Codex CLI 0.180.0.

> On `main`, a single message can create or edit several tasks, including repeated edits to the same one. The published npm package `0.3.0` allows one change per message and still asks for confirmation on some edits. See the [development setup](#development-quick-start) to run from source.

In a paired Weixin or Feishu chat, say “Tell me when my tea has steeped for three minutes” or “Every Tuesday at 9 AM, remind me to submit my report.” You can follow up with “Move that to ten” or “Skip this week.” Chat-Codex immediately sends a separate receipt for changes, using text on Weixin and an action card when available on Feishu. The Codex answer follows separately. Errors are reported even in silent mode. Check the time and zone on the receipt. The host time zone is the default.

Try “Move my report reminder to Wednesday at ten, change its text to include the figures, and remind me about a meeting at two.” Each change is saved independently. Earlier successes survive a later error. Editing only the text preserves the original schedule and pause state.

Ordinary messages go directly to the bound Codex conversation. New sessions register `manage_reminder`. For an older session without the tool, the first eligible text receives one short English hint about `chat-codex timer`. Restarting or switching sessions does not repeat it. Use `/timer guide` to explicitly request another hint.

Running `npm run chat-codex` builds the project and makes the matching command available to its Codex child process even with an older global installation. No user Codex config, Skill or MCP installation is required. Local data commands require an active, authorized tool call. A read-only sandbox can prevent local communication.

A follow-up like “Remind me in 15 minutes” uses the time the follow-up arrived, even during another task. At each occurrence, Chat-Codex sends the task to the original chat's currently bound session. Each input includes the scheduled and actual submission times, weekday and time zone. A busy session receives the inputs in order without waiting for earlier answers. Codex can answer several in one turn. The bridge sends that answer once. Model and permission settings are inherited. Each execution uses model quota.

“已投递到当前轮次” means Codex accepted an input during an active turn. Check channel receipts separately. The terminal shows one timer entry for each successful submission. Regular progress and message logs continue as usual. To inspect scheduled runs from source, use `node dist/src/cli.js logs --timer`. Add a displayed `T-` reference to filter by task. The timer view shows the actual scheduled prompt and outgoing message pages. Check the delivery events for acceptance. Use `--no-text` before sharing output.

- Send `/timer` for tasks and delivery status. Use the latest list numbers with `/timer show 1`, `/timer pause 1`, `/timer resume 1`, `/timer skip 1` and `/timer cancel 1`. Cancellations can be undone for five minutes.
- In a paired chat, you can create, edit, move, snooze, pause, resume, skip, cancel or undo a cancellation in one step. Quotes provide context. Only your own instructions authorize changes. A matching active task with the same schedule is reused.
- In a paired Feishu group, an admin or super admin can say “@Bot Remind everyone here to join the meeting in three minutes” or “@Bot Check the project every Tuesday at 9 AM and post the changes here.” Clear requests for the whole group take effect immediately. Results go only to that group. Use a DM for personal reminders.
- Scheduled work stays in its original project and follows the bound session's permissions and execution approvals. Legacy checks pause if those permissions exceed their original read-only scope.
- Press `m` on the home screen or `t` in the live log. Use `←` and `→` to filter by channel, `Tab` by status, `c` by chat, and `/` to search. Press `Enter` for the full task or `h` for execution history.
- Press `p` to pause or resume, `s` to skip the next occurrence, `x` to cancel, or `u` to undo cancellation within five minutes. Check ambiguous deliveries on the device before pressing `f` to resend unconfirmed pages. Offline changes persist immediately. Resends wait for the service to run.
- Keep the host awake, the service running and the channel connected. Model and network latency affect arrival. Intervals accept positive whole seconds. On restart or detected wake, Chat-Codex skips missed occurrences and sends one warning per affected task to the original chat. One-time tasks end. Recurring tasks resume on their original schedule.
- Setup receipts show local time and recurrence in a Weixin text block or green Feishu card. Successful runs send only the Codex answer as the message body. On Feishu, snoozing adds a run ten minutes later and preserves the original schedule. You can also acknowledge the result or pause future occurrences of a recurring task. Platform acceptance does not guarantee a phone notification.

Protect `~/.chat-codex/state/bridge/reminders.sqlite`. It contains instructions, chat identifiers, run status, final results and page receipts. Run history is retained for 30 days. See the [design](docs/reminders/README.md) and [test report](reports/tests/bound-reminder-session.zh-CN.md) in Chinese.

## Feishu Group Chats

**Group reception is off by default for each bot.** You can enable it locally before pairing a DM.

1. **Enable group reception.** In the TUI, open **Manage channels** (管理渠道), select your Feishu bot, and choose **Enable group reception** (开启群聊接收). Start the service. If it's already running, you can also send `/group on` in a **paired DM** with that bot.
2. **Pair the group.** Add the bot to your group and send `@Bot hello`. Read the pairing code in the terminal running Chat-Codex. Have the intended group lead send `@Bot /pair <code>` in the same group. **The first person to complete pairing becomes the group's Chat-Codex super admin.**
3. **Register a display name.** Each participant, including the super admin, sends `@Bot /name Alex` once with their own name. Permissions use the member's Feishu Open ID.
4. **Start a task.** Try `@Bot Find out why the tests are failing and propose a fix.` Teammates can mention the bot to add details or mention it in a reply to reference an earlier message.

Select the bot in Feishu's mention picker wherever you see `@Bot`. **Mention it in every group message, command, and attachment.** Mentioning everyone alone won't trigger the bot. Send `@Bot /help` to see the commands available to you.

| Role | Common actions |
| --- | --- |
| Registered members | Ask questions, share images and files, add instructions, answer prompts, and check identity with `/whoami`. |
| Admins and super admin | Check or stop a task with `/status` and `/stop`, manage your own group schedules with `/timer`, request files with `/sendfile`, and check approval rules with `/group policy`. |
| Super admin only | Appoint admins with `/group admin add @member`, change approval rules, and manage models, permissions, and plan mode. |

- **Task approvals.** By default, admins and the super admin handle one-time approvals with `@Bot /OK <id>` or `@Bot /NO <id>`. The super admin can open one-time approvals to other members. Groups do not support `/P`.
- **Permission changes.** The person who requests an admin or approval policy change must send `@Bot /group confirm <code>` within 60 seconds.
- **Session bindings.** Groups do not support `/new`, `/resume`, `/use`, or `/sessions`. Select an existing session or working directory in **Chat bindings** (聊天绑定) in the TUI.

To disable reception for all groups using this bot, send `/group off` in a paired Feishu DM or turn it off in the TUI. Pairings, permissions, and bindings are preserved. See the [Feishu group guide (Chinese)](docs/feishu-group-chat-guide.zh-CN.md).

## Checking the last run

Run `chat-codex logs --last` to inspect the most recent run. Replace `--last` with `--tail 100` to read recent events, `--trace <id>` to follow a task, or `--path` to find the directory. These local commands do not connect to a chat channel.

Service diagnostics go to `~/.chat-codex/logs/` by default. Set `CHAT_CODEX_LOG_DIR` to choose another directory. Runtime and crash files contain event stages and pseudonymous identifiers. They exclude chat content, commands, tokens and raw error messages. Old logs rotate at 10 MiB per file with a seven-day, 100 MiB retention target. A hard kill or disk failure can leave the final events unwritten.

Scheduled prompts and outgoing pages are saved separately under `timer-messages/` in the log directory. These plaintext files can contain sensitive material even after common credentials have been masked. Ordinary chats are excluded. Set `CHAT_CODEX_TIMER_LOG_TEXT=0` and restart to disable new body records. Existing files, the live terminal and the local scheduling database are unaffected. Use `logs --trace <id> --text` to inspect a single execution.

## Tech Stack

| Area | Technology |
| --- | --- |
| Runtime | Node.js 22+ |
| Language | TypeScript / ESM |
| TUI | Ink + React |
| Codex integration | Codex app-server, `codex exec --json` fallback |
| Weixin channel | Adapted `@tencent-weixin/openclaw-weixin` communication capability |
| Feishu channel | `@larksuiteoapi/node-sdk` + WebSocket |
| State | Local JSON files |
| Tests | Node.js test runner |

## Development Quick Start

```bash
git clone https://github.com/uluckyXH/Chat-Codex.git
cd Chat-Codex
npm ci
npm run chat-codex
```

`npm run chat-codex` builds the current source and starts the TUI. Stop the old service before switching builds so two processes don't consume messages for the same bot.

## Development Commands

| Command | Purpose |
| --- | --- |
| `npm run build` | Compile TypeScript into `dist/` |
| `npm test` | Build and run all unit and integration tests |
| `npm run test:unit` | Run unit tests |
| `npm run test:integration` | Run integration tests |
| `npm run chat-codex` | Start the development Chat-Codex TUI |
| `npm run test:codex` | Test the installed Codex CLI with isolated sessions, a local model fixture and simulated Weixin progress delivery |
| `npm run cli:chat-codex` | Equivalent development entry |
| `chat-codex --version` | Show the installed Chat-Codex version |
| `chat-codex version` | Show Chat-Codex and Node.js versions |
| `npm run cli:mock` | Mock channel loop |
| `npm run cli:terminal:mock` | Terminal channel + MockCodex |
| `npm run cli:terminal:codex` | Terminal channel + real Codex |
| `npm run cli:weixin:status` | Weixin helper status check |
| `npm run cli:weixin:login` | Weixin helper QR login |
| `npm run cli:feishu:status` | Feishu helper credential and bot identity check |

## Architecture

```text
Chat User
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
  |-- AppServerCodexAdapter (default)
  |-- ExecCodexAdapter (fallback)
  |
  v
Codex CLI / Codex app-server
```

Core boundaries:

- Codex integration only goes through `CodexAdapter`.
- Chat channels only go through `ChannelAdapter`.
- Bridge Core owns generic routing, queues, session binding, approvals, permissions, and Codex turn scheduling.
- Login, platform tokens, cursors, rate limits, retries, typing, and media upload belong to concrete channel adapters.
- Channel-specific delivery behavior is expressed through `ChannelCapabilities` and `ChannelDeliveryPolicy`.

Stable route key:

```text
<channelId>:<accountId>:<conversationKind>:<conversationId>
```

Normal messages for the same route are serialized. Different routes can run different Codex sessions concurrently. A Codex session can only belong to one route.

## Chat Commands

Use `/help` for grouped commands and `/status` for current work, pending actions and context usage. `/status full` adds session IDs, the working directory and token details. Weixin uses plain text sections. Feishu DMs include card controls for refreshing and switching views. Group help reflects the sender’s role.

The command table below covers **Weixin and Feishu DMs**. See [Feishu Group Chats](#feishu-group-chats) for role-specific group commands.

Use the default `codex app-server` mode for two-way input. Optional questions let work continue. In Weixin and Feishu DMs, follow the prompt to reply with `2` for the second option or `1 2` to choose the first option for question one and the second for question two. If several sets are open or you just answered another set, quote the relevant message when prompted.

You can reply with a unique option label or type your answer to a single open-ended question. Numbers and percentages are sent as written. For several text questions or a mix of choices and text, send **one message with one line per question**. Use `跳过` on a line to skip that question when offered. Feishu forms accept custom answers directly. Text entered alongside a selected option is a note.

Follow a screenshot with a caption or a task using `/plan`, `/code` or `/sendfile`. If the prompt associates the screenshot with a question, send the caption to answer, `跳过` to skip without sending the image, or `/cancel` to discard the image and keep the question. Check `/status` for the staged count. Weixin acknowledges the first file immediately and groups reminders for two seconds.

Weixin downloads attachments and remote media only from public addresses. The default limit is 100 MiB per download. Set `CHAT_CODEX_WEIXIN_MEDIA_MAX_MIB=200` before starting the bridge to raise it. Local files sent with `/sendfile` are unaffected.

For blocking questions, follow the same prompts in DMs. Reply with `2 1 3`, `2,1,3` or `２、１、３` to answer three choices. You can still send `/a2` to choose the second option or `/a0` to skip. Use `/q` to review outstanding questions and keep previous answers. When a question includes a selector, copy the full command from its prompt.

During `/resume` selection, `1`, `/use 1` and `/resume 1` all select the first item on the displayed page. When browsing `/sessions`, use `/use 1` to switch. Switching clears old staged attachments. If the target changes after a permission warning, check the new scope before confirming.

Feishu supports buttons, multi-question forms, plan actions and single-use group approvals. Subscribe to `card.action.trigger` for button callbacks. Set `CHAT_CODEX_FEISHU_QUESTION_CARDS=0` to use text for questions and controls. Mandatory human decisions require fresh approval each time.

Weixin presents one approval at a time. Review it and send `/ok` or `/no` on its own. Wait for the next prompt before replying again. Use `/status` for the queue size and `/status full` for the current request. Feishu keeps separate cards that you can handle in any order. With several pending requests, click the relevant card, quote the matching message or use the exact command offered for that item.

**MCP tool approvals** show the server and tool. Use `/ok` once or `/no` to decline on Weixin, or use the Feishu card. In DMs, `/p` is available only when Codex offers a session grant. Groups keep their existing approval policy and permit only single-use decisions. Argument values stay out of the prompt. If unsure, decline and check the operation first. Forms that need input, browser authorization and device verification require local interaction. See the [MCP approval guide](docs/mcp-tool-approvals.zh-CN.md) in Chinese.

Network approvals show the target host, protocol and port when provided. The prompt also lists extra network and file permissions. If Chat-Codex cannot interpret the target or permission scope, check Codex locally.

Long replies are paginated. Answers over eight parts can be delivered as a Markdown file when permitted. Use `/retry <id>` in the original chat and session to resend unfinished parts. Check for duplicates before confirming an uncertain delivery. Failed replies expire after 30 minutes or a restart. Weixin can recover undispatched ordinary messages from an encrypted local journal when the original trusted session still matches.

| Command | Purpose |
| --- | --- |
| `/help` | Show available commands for the current channel |
| `/group on` / `/group off` | Toggle group reception for this bot from a paired Feishu DM |
| `/q` / `/q Q<id>` | Review pending questions or a specific set |
| `/retry <id>` | Retry the unfinished parts of an answer in the original session |
| `/new` | Create a new Codex session for the current chat route |
| `/new chat <task>` | Start a conversation with a task and any files attached to the same message |
| `/resume [session\|number]` | Resume and bind an existing Codex session |
| `/use [session\|number]` | Switch the active session for the current route |
| `/sessions` | List sessions owned or used by the current route |
| `/sessions all` | List locally discoverable Codex sessions |
| `/status` / `/status full` | Show a task overview or detailed session, usage and diagnostic information |
| `/whoami` | Show current channel, route, sender, and conversation identity |
| `/debug` | Show debug state |
| `/stop` | Stop the running Codex turn for the current route |
| `/cancel` | Exit session selection, cancel a compaction confirmation or clear staged attachments |
| `/OK` | Approve the current identified request once |
| `/P` | Approve for this session only when the server allows it in a private chat |
| `/NO` | Decline the selected request. If cancellation is the only negative choice, this stops the turn. |
| `/permission` | Show permission mode and scope. Switch while idle. With no bound session, the setting affects future sessions. |
| `/permission approval` | Switch back to approval mode |
| `/permission auto confirm` | Enable auto-review where supported. Also accepts `/permission approve-for-me confirm` |
| `/permission full confirm` | Switch to full permission mode |
| `/plan` / `/plan <task>` | Enter plan mode, or run a task in plan mode |
| `/code` / `/code <task>` | Enter code mode, or run a task in code mode |
| `/goal [objective]` | Show or set the experimental Goal |
| `/goal pause` / `/goal resume` / `/goal clear` | Manage experimental Goal state |
| `/model` | Show available models |
| `/model <model or number> [effort]` | Use a model name or a number from the last displayed list. For hidden models, use `/model all` followed by `/model all 1` for the first entry |
| `/model effort <effort>` | Switch reasoning effort only |
| `/model default` | Clear the current session model override |
| `/sendfile <task>` | Allow Codex to declare files for this turn |
| `/compact` | Compact the current session history; requires `/compact confirm` |
| `/timer` | Manage [scheduled tasks](#scheduled-tasks) and check recent results. |
| `/progress` | Check commentary settings. Weixin defaults to `silent` and Feishu to `brief`. |
| `/fff` | Weixin-only silent refresh |

### Commentary on Weixin and Feishu

Weixin starts in **silent** mode. Feishu starts in **brief** mode. Both channels keep reasoning summaries, plan updates, searches, file changes, commands and tool events in the local transcript. There is no automatic task-start message.

- `/progress silent` suppresses routine commentary. Plan mode still sends occasional commentary.
- `/progress brief` sends only Codex’s own progress notes as text and combines nearby notes.
- `/progress realtime` sends each complete note separately on Feishu.
- `/progress default` clears the saved override for this Weixin chat. Set `CHAT_CODEX_WEIXIN_PROGRESS=brief` to enable commentary by default for chats without an override.

Warnings, errors, approval requests, questions and final replies are delivered separately. If a turn ends successfully with no final answer, the last undelivered note serves as the answer. Weixin text limits still apply. Weixin remembers each chat’s settings across restarts. Feishu settings last for the current service run. In groups, only the super admin can change the mode.

On `main`, trusted Weixin DMs cache the latest Weixin reply token in the account's private `accounts/<account>/context-tokens/` directory. The encrypted cache is scoped to the login, pairing and recipient. It contains no message body or Codex conversation history. Protect the whole state directory, which also holds login credentials. After upgrading, send a message or use `/fff` to refresh without starting a Codex turn. Revoking trust clears the chat's cache.

## File Sending

Local paths, Markdown images, and `file://` references in ordinary replies are shown as text and are not sent automatically.

To allow Codex to generate and send files for one turn, send:

```text
/sendfile <task>
```

Bridge only parses internal protocol lines at the end of the final Codex reply:

```text
BRIDGE_SEND_FILE: /absolute/path/to/file
```

At most 3 files are sent per turn. Protocol lines are not shown to chat users.

## Documentation

- [Feishu group setup and permissions (Chinese)](docs/feishu-group-chat-guide.zh-CN.md)
- [docs/README.md](docs/README.md): documentation index and recommended reading order.
- [docs/requirements.zh-CN.md](docs/requirements.zh-CN.md): requirements and boundaries.
- [docs/technical-design.zh-CN.md](docs/technical-design.zh-CN.md): technical design and architecture.
- [docs/channel-delivery-policy.zh-CN.md](docs/channel-delivery-policy.zh-CN.md): channel delivery policy.
- [docs/multi-channel-design.zh-CN.md](docs/multi-channel-design.zh-CN.md): multi-channel route/session binding and concurrency design.
- [docs/local-state-persistence.zh-CN.md](docs/local-state-persistence.zh-CN.md): local persistence and session owner constraints.
- [docs/ink-tui-interaction-design.zh-CN.md](docs/ink-tui-interaction-design.zh-CN.md): TUI interaction design.
- [docs/development-and-test.zh-CN.md](docs/development-and-test.zh-CN.md): development and testing rules.
- [reports/tests/](reports/tests/): Chinese test reports.

## License

[MIT License](LICENSE).

Authors: 小黄 and Codex.
