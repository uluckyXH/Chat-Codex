import type { ChannelPanel } from "../protocol/channel.js";
import type { ChannelDeliveryPolicy } from "../protocol/delivery-policy.js";
import type { CodexSessionContextUsage } from "../codex/types.js";
import { commentaryCommands, formatProgressModeChoices } from "./progress-modes.js";

type Line = string | undefined | false;

export function section(title: string, ...lines: Line[]) {
  return { title, lines: lines.filter((line): line is string => Boolean(line)) };
}

export function panel(headline: string, ...sections: ChannelPanel["sections"]): ChannelPanel {
  return { headline, sections: sections.filter((part) => part.lines.length > 0) };
}

export function panelText(title: string, body: ChannelPanel): string {
  return [
    `╭─【Chat-Codex · ${title}】\n│ ${body.headline}\n╰────────────`,
    ...body.sections.map((part) => [`▸ ${part.title}`, ...part.lines].join("\n")),
  ].join("\n\n");
}

export function chatHelp(policy: ChannelDeliveryPolicy, canToggleGroups: boolean, timers = false): ChannelPanel {
  const progress = policy.progressCommand === "enabled";
  return panel("直接发任务，或发送下方命令",
    section("常用操作",
      "/status  查看进度和待办",
      timers && "/timer  管理提醒 · 也可直接说「每周二早上九点提醒我交周报」",
      "/stop  停止任务",
      "/cancel  退出选择、取消压缩确认或清空暂存附件",
      "/new  新建会话    /resume  恢复会话",
      "/new chat 任务  在新会话执行，可随附图片",
      "/plan  先做计划    /code  切回执行",
      "/sendfile 任务  允许本轮发送文件"),
    section("回答与审批",
      "/q  重看问题和答题进度",
      "选择题  按题序回数字，如 1 2 或 1，2",
      "文字题  直接回复。多道文字题和混合题每题一行，一起发送",
      "暂停题和可选题按提示回答。也可用 /a 2 1 3，/a0 跳过当前题",
      "/OK  允许一次    /NO  按提示拒绝或中止",
      "MCP 工具审批也用 /OK 或 /NO，飞书可点卡片",
      "/P  仅在审批提示允许时，本会话内同类操作通过",
      "/retry 编号  补发未送达的结果"),
    section("进度与设置",
      ...(progress && policy.progress === "commentary" ? commentaryCommands(policy) : []),
      progress && policy.progress !== "commentary" && `/progress  ${formatProgressModeChoices(policy, " / ")}`,
      "/model  查看模型，按列表编号或名称切换",
      "/permission  查看和设置权限",
      "/context-refresh  发送前刷新策略"),
    section("会话与目标",
      "/sessions  历史会话    /use 编号  切换到本页对应会话",
      "/sessions cwd  按目录浏览",
      "/sessions all  全部    /session ID  详情",
      "/goal  查看目标或设置新目标",
      "/compact  压缩上下文（需确认）"),
    section("渠道与排查",
      canToggleGroups && "/group on 或 /group off  切换群聊接收",
      ...policy.refreshCommands.map((item) => `/${item.command}  ${item.description}`),
      "/status full  完整状态和用量",
      "/whoami  当前身份    /debug  诊断",
      "/help  重看命令"),
  );
}

export function contextMeter(context?: CodexSessionContextUsage): string | undefined {
  if (!context) return;
  const used = context.last.totalTokens;
  const total = context.modelContextWindow;
  if (!total || total <= 0) return `上下文  ${used.toLocaleString("en-US")} token`;
  const ratio = Math.max(0, used / total);
  const filled = Math.min(10, Math.round(ratio * 10));
  return `上下文  ${"▰".repeat(filled)}${"▱".repeat(10 - filled)}  ${Math.round(ratio * 1000) / 10}%`;
}
