import type { CodexPermissionMode, CodexRunPolicy } from "../../codex/codex-cli.js";
import type { CodexAdapter } from "../../codex/types.js";
import type { ChannelMessage, ChannelTarget } from "../../protocol/channel.js";
import type { MemoryStateStore } from "../../state/memory-state-store.js";
import type { BridgeDelivery } from "../delivery.js";
import type { BridgeStatusText } from "../status-text.js";
import { isConfirmed } from "../formatters.js";

export interface PermissionCommandOptions {
  previews: Map<string, { mode: CodexPermissionMode; sessionId?: string; actor: string }>;
  codex: CodexAdapter;
  state: MemoryStateStore;
  delivery: BridgeDelivery;
  busy: boolean;
  statusText: BridgeStatusText;
  runPolicyStatus(sessionId?: string): ReturnType<NonNullable<CodexAdapter["getRunPolicyStatus"]>> | undefined;
}

export async function handlePermissionCommand(
  options: PermissionCommandOptions,
  message: ChannelMessage,
  target: ChannelTarget,
  args: string[],
): Promise<void> {
  if (!options.codex.getRunPolicy || !options.codex.setRunPolicy) {
    await options.delivery.sendText(target, "当前 Codex Adapter 不支持运行时切换权限模式。");
    return;
  }
  const binding = options.state.getBinding(message.routeKey);
  const sessionId = binding?.sessionId;
  const modes = options.runPolicyStatus(sessionId)?.supportedPermissionModes ?? ["approval", "approve-for-me", "full"];
  const group = message.groupPolicy === "feishu";
  const raw = args[0]?.toLowerCase();
  if (!raw) {
    const controls = [
      { mode: "approval", label: "手动审批" },
      { mode: "approve-for-me", label: "了解自动审阅" },
      { mode: "full", label: "查看完全权限风险" },
    ] as const;
    await options.delivery.sendControls(target, "权限设置", options.statusText.permissionText(sessionId, message, options.busy),
      options.busy ? [] : controls.filter(c => modes.includes(c.mode))
        .map(c => ({ label: c.label, command: "permission", args: [c.mode] })));
    return;
  }
  const mode = permissionMode(raw);
  if (!mode || !modes.includes(mode)) {
    const reason = mode === "approve-for-me" ? "当前 Codex Adapter 不支持 Approve for me。"
      : mode ? "当前接入不支持该权限模式。" : "未知权限模式。";
    await options.delivery.sendText(target, reason + "设置未变，发送 /permission 查看可用模式。");
    return;
  }
  const scope = sessionId ? `作用范围  当前会话 ${sessionId}` : "作用范围  默认策略，会影响后续新会话";
  const previous = options.previews.get(message.routeKey);
  const changed = previous && (previous.actor !== message.sender.id || previous.mode !== mode || previous.sessionId !== sessionId);
  if (mode === "approval" && args.length !== 1) {
    await options.delivery.sendText(target, "设置未变。恢复手动审批请发 /permission approval。");
    return;
  }
  if (mode !== "approval" && (!isConfirmed(args.slice(1)) || changed)) {
    options.previews.set(message.routeKey, { mode, actor: message.sender.id, sessionId });
    const explanation = mode === "full"
      ? "完全权限会跳过审批和沙箱，Codex 可以直接执行命令并修改工作区外的文件。请仅对可信任务启用。"
      : "Approve for me 会让 Codex 自动审阅审批请求。保留工作区沙箱，仍可能要求本人确认。";
    await options.delivery.sendText(target, [
      ...(changed ? ["确认对象已变化，请核对当前会话和权限模式。"] : []),
      explanation, scope, "", "尚未切换。确认后发送下方完整命令。", `${group ? "@机器人 " : ""}/permission ${mode} confirm`,
    ].join("\n"));
    return;
  }
  const policy: CodexRunPolicy = mode === "full" ? { permissionMode: mode } : { permissionMode: mode, sandbox: "workspace-write" };
  options.codex.setRunPolicy(policy, sessionId);
  options.previews.delete(message.routeKey);
  if (sessionId) options.state.setSessionRunPolicy(sessionId, policy);
  const info = options.runPolicyStatus(sessionId);
  const explanation = mode === "full"
    ? "后续任务将跳过审批和沙箱。用完请发 /permission approval 恢复工作区沙箱。"
    : mode === "approve-for-me"
      ? "后续任务使用自动审阅，保留工作区沙箱。"
      : info && !info.interactiveApprovals
        ? "已请求使用工作区沙箱。当前接入尚未确认交互审批能力。"
        : "后续任务使用工作区沙箱，需要授权时会提示你。";
  await options.delivery.sendText(target, [`已切换 Codex 权限模式: ${mode}`, scope, explanation].join("\n"));
}

function permissionMode(raw: string): CodexPermissionMode | undefined {
  if (["approval", "approve", "safe", "审批"].includes(raw)) return "approval";
  if (["approve-for-me", "auto", "自动审批", "帮我审批"].includes(raw)) return "approve-for-me";
  if (["full", "danger", "完全权限"].includes(raw)) return "full";
}
