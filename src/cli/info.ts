import { CHAT_CODEX_DISPLAY_NAME, chatCodexTitle, chatCodexVersion, chatCodexVersionSummary } from "../runtime/package-info.js";

export function cliInfo(command: string | undefined): string | undefined {
  if (command === "--version" || command === "-v") return chatCodexVersion();
  if (command === "version") return chatCodexVersionSummary();
  if (command !== "help" && command !== "--help" && command !== "-h") return undefined;
  return [
    chatCodexTitle(),
    "",
    "Commands:",
    "  chat-codex                         启动统一交互入口（管理渠道并启动 Codex）",
    "  chat-codex version                 查看 Chat-Codex 和 Node.js 版本",
    "  chat-codex test                    运行本地 mock Codex/Channel 流程",
    "  chat-codex terminal mock           启动本地终端通道 + MockCodex",
    "  chat-codex terminal codex          启动本地终端通道 + Codex",
    "",
    "Options:",
    "    -v, --version                   输出版本号",
    "    --session new|last|<id>          设置启动时首个微信私聊预设；不会绑定整个微信账号",
    "    --cwd <dir>, --workdir <dir>     设置新会话工作目录；目录不存在会自动创建",
    "    --permission approval|approve-for-me|full",
    "                                      设置审批、自动审阅或完全权限",
    "    --codex-adapter app-server|exec  设置 Codex 接入方式；默认 app-server，支持微信审批",
    "    --yes-dangerously-full           非交互确认完全权限",
    "    --progress silent|brief|realtime     设置默认进度投递模式；realtime 仅在渠道策略允许时生效",
    "    --max-concurrent-turns <n>       设置全局 Codex turn 并发上限；默认不限制",
    "    --no-tui                        使用普通 prompt 交互，不进入 Ink TUI",
    "    --no-interactive                 非交互启动；需要已有微信登录态",
    "  chat-codex logs --last             查看最近运行日志（另支持 --path、--tail、--trace）",
    "  chat-codex logs --timer [编号]      查看定时记录与正文，分享前加 --no-text 隐藏正文",
    "  chat-codex logs --trace 编号 --text  查看一次执行及定时消息正文",
    "  chat-codex weixin status           查看 WeixinAdapter 当前状态",
    "  chat-codex weixin login            显示终端二维码并等待微信扫码登录",
    "  chat-codex feishu status           查看飞书配置和连接状态",
    "  chat-codex start                   当前等同 terminal mock",
    "",
    `${CHAT_CODEX_DISPLAY_NAME}: ${chatCodexVersion()}`,
  ].join("\n");
}
