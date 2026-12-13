import type { ChannelPanel } from "../protocol/channel.js";
import type { ChannelDeliveryPolicy } from "../protocol/delivery-policy.js";
import type { CodexSessionContextUsage } from "../codex/types.js";
import { formatProgressModeChoices } from "./progress-modes.js";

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

export function chatHelp(policy: ChannelDeliveryPolicy, canToggleGroups: boolean): ChannelPanel {
  const progress = policy.progressCommand === "enabled";
  return panel("直接发任务，或发送下方命令",
    section("常用操作",
      "/status  查看进度和待办",
      "/stop  停止任务    /cancel  取消等待",
      "/new  新建会话    /resume  恢复会话",
      "/plan  先做计划    /code  切回执行",
      "/sendfile 任务  允许本轮发送文件"),
    section("回答与审批",
      "/q  重看问题    /a 2 1 3  按题序回答",
      "/OK  允许一次    /NO  拒绝",
      "/P  允许本会话内的同类操作",
      "/retry 编号  补发未送达的结果"),
    section("进度与设置",
      progress && policy.summariesAsTools && "/progress tools  微信原生摘要（试用）",
      progress && policy.summariesAsTools && "/progress test  单次测试 read 进度",
      progress && policy.summariesAsTools && "/progress silent  恢复静默",
      progress && (policy.summariesAsTools
        ? "/progress brief  文字摘要"
        : `/progress  ${formatProgressModeChoices(policy, " / ")}`),
      progress && policy.summariesAsTools && "/progress default  跟随启动配置",
      "/model  模型与思考程度",
      "/permission  查看和设置权限",
      "/context-refresh  发送前刷新策略"),
    section("会话与目标",
      "/sessions  历史会话    /use 编号  切换",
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
