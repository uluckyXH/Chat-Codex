<h1 align="center">Chat-Codex</h1>

<p align="center">
Use your local Codex CLI in Weixin DMs, Feishu DMs, and Feishu group chats.
</p>

<p align="center">
<a href="README.md">简体中文</a> ·
<a href="#feishu-group-chats">Set up a Feishu group</a> ·
<a href="docs/README.md">Docs</a> ·
<a href="docs/development-and-test.zh-CN.md">Development Guide</a> ·
<a href="https://linux.do/t/topic/2190139">LINUX DO Discussion</a>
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

Chat-Codex connects Weixin and Feishu to the Codex CLI on your computer. Start a task from your phone, add instructions, answer questions, and review approvals. Progress, results, and files return to the chat where you started the task.

In a **Feishu group**, one teammate can upload a screenshot, another can add steps to reproduce the issue, and an admin can review the requested action. Members share the group's Codex session. Other groups and direct messages keep their own context.

<p align="center">
  <img src="docs/chat-codex-tui-screenshot.png" alt="Chat-Codex launcher with channel status, defaults and pairing counts" width="900">
  <br>
  <sub>Terminal interface on main with sample data. <a href="#terminal-controls">See keyboard controls</a>.</sub>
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

Feishu group support starts with `0.1.6`. The `0.1.7` npm release includes group pairing, roles, and text approvals. For native Weixin progress summaries, the updated terminal interface, question forms, group approval cards, log queries, and delivery retries, [run the source build](#development-quick-start) from `main`.

```bash
# Install Chat-Codex globally
npm install -g chat-codex

# Start the TUI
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
| Admins and super admin | Check or stop a task with `/status` and `/stop`, request files with `/sendfile`, and check approval rules with `/group policy`. |
| Super admin only | Appoint admins with `/group admin add @member`, change approval rules, and manage models, permissions, and plan mode. |

- **Task approvals.** By default, admins and the super admin handle one-time approvals with `@Bot /OK <id>` or `@Bot /NO <id>`. The super admin can open one-time approvals to other members. Groups do not support `/P`.
- **Permission changes.** The person who requests an admin or approval policy change must send `@Bot /group confirm <code>` within 60 seconds.
- **Session bindings.** Groups do not support `/new`, `/resume`, `/use`, or `/sessions`. Select an existing session or working directory in **Chat bindings** (聊天绑定) in the TUI.

To disable reception for all groups using this bot, send `/group off` in a paired Feishu DM or turn it off in the TUI. Pairings, permissions, and bindings are preserved. See the [Feishu group guide (Chinese)](docs/feishu-group-chat-guide.zh-CN.md).

## Checking the last run

After building from source, run `node dist/src/cli.js logs --last` in the repository. Replace `--last` with `--tail 100` to read recent events, `--trace <id>` to follow a task, or `--path` to find the directory. These local commands do not connect to a chat channel.

Service diagnostics go to `~/.chat-codex/logs/` by default. Set `CHAT_CODEX_LOG_DIR` to choose another directory. Files contain event stages and pseudonymous identifiers. They exclude chat content, commands, tokens and raw error messages. Old logs rotate at 10 MiB per file with a seven-day, 100 MiB retention target. A hard kill or disk failure can leave the final events unwritten.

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

The source build uses the default app-server mode for two-way input. Optional questions let work continue. Reply with a digit only when the prompt explicitly offers that shortcut. For blocking questions, use `/a2` to choose the second option, `/a0` to skip, or `/a 2 1 3` to answer three questions together. Use `/q` to review pending questions. When a question includes a selector, copy the full command from its prompt.

Feishu supports buttons, multi-question forms, plan actions and single-use group approvals. Subscribe to `card.action.trigger` for button callbacks. Set `CHAT_CODEX_FEISHU_QUESTION_CARDS=0` to use text for questions and controls. Mandatory human decisions require fresh approval each time.

Long replies are paginated. Answers over eight parts can be delivered as a Markdown file when permitted. Use `/retry <id>` in the original chat and session to resend unfinished parts. Check for duplicates before confirming an uncertain delivery. Failed replies expire after 30 minutes or a restart. Weixin can recover undispatched ordinary messages from an encrypted local journal when the original trusted session still matches.

| Command | Purpose |
| --- | --- |
| `/help` | Show available commands for the current channel |
| `/group on` / `/group off` | Toggle group reception for this bot from a paired Feishu DM |
| `/q` / `/q Q<id>` | Review pending questions or a specific set in the source build |
| `/retry <id>` | Retry the unfinished parts of an answer in the original session in the source build |
| `/new` | Create a new Codex session for the current chat route |
| `/resume [session\|number]` | Resume and bind an existing Codex session |
| `/use [session\|number]` | Switch the active session for the current route |
| `/sessions` | List sessions owned or used by the current route |
| `/sessions all` | List locally discoverable Codex sessions |
| `/status` / `/status full` | Show a task overview or detailed session, usage and diagnostic information |
| `/whoami` | Show current channel, route, sender, and conversation identity |
| `/debug` | Show debug state |
| `/stop` | Stop the running Codex turn for the current route |
| `/OK` | Approve the latest pending approval for the current route |
| `/P` | Approve for this session only when the server allows it in a private chat |
| `/NO` | Deny the latest pending approval |
| `/permission` | Show current session permission |
| `/permission approval` | Switch back to approval mode |
| `/permission approve-for-me confirm` | Switch to auto-review approval mode |
| `/permission full confirm` | Switch to full permission mode |
| `/plan` / `/plan <task>` | Enter plan mode, or run a task in plan mode |
| `/code` / `/code <task>` | Enter code mode, or run a task in code mode |
| `/goal [objective]` | Show or set the experimental Goal |
| `/goal pause` / `/goal resume` / `/goal clear` | Manage experimental Goal state |
| `/model` | Show available models |
| `/model <model or number> [effort]` | Switch model and reasoning effort |
| `/model effort <effort>` | Switch reasoning effort only |
| `/model default` | Clear the current session model override |
| `/sendfile <task>` | Allow Codex to declare files for this turn |
| `/compact` | Compact the current session history; requires `/compact confirm` |
| `/progress` | Weixin supports `tools / silent / brief / default`. Feishu supports `realtime / silent / brief`. |
| `/fff` | Weixin-only silent refresh |

### Weixin progress trial

The source build defaults to `/progress tools` on Weixin. Each completed Codex commentary, public summary or plan update is carried by a matching pair of native progress events, even when no tool runs. Commands and raw tool output stay off this path. Approvals, questions and final answers are delivered separately.

In a paired Weixin DM, send `/progress test` once to try the four-byte name `read`. This command does not read files, start Codex or change your progress mode. Check for a native progress indicator separately from the text report. Normal summaries use `Agent` followed by a space and the summary.

Use `/progress silent` to restore the previous behavior, including low-frequency commentary in plan mode. Use `/progress brief` for ordinary text summaries. The setting persists per chat. `/progress default` follows the startup default again. To change the default for chats without an override, start with `CHAT_CODEX_WEIXIN_PROGRESS=silent npm run chat-codex`.

Each pair still uses two `sendmessage` requests. Weixin may collapse or hide these events, and delivery limits can still apply. Check the phone against the local log before relying on this mode.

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
