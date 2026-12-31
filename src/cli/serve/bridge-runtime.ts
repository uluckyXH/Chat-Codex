import { reminderFile } from "../actions/reminder-actions.js";
import { Bridge } from "../../bridge/bridge.js";
import { LimitedTurnScheduler } from "../../bridge/turn-scheduler.js";
import { ChannelRegistry } from "../../channels/registry.js";
import { AppServerCodexAdapter } from "../../codex/app-server-codex-adapter.js";
import { ExecCodexAdapter } from "../../codex/exec-codex-adapter.js";
import type { CodexAdapter } from "../../codex/types.js";
import { ConsoleLogger } from "../../logging/logger.js";
import { logDirectory } from "../../logging/runtime-events.js";
import { ConsoleTranscriptSink } from "../../logging/transcript.js";
import { chatCodexTitle } from "../../runtime/package-info.js";
import { FileStateStore } from "../../state/file-state-store.js";
import type { ChannelActions } from "../actions/channel-actions.js";
import type { PreparedServeStartup, ServeChannelPlan } from "../launcher-types.js";
import { RuntimeLogStore, RuntimeTuiLogger, RuntimeTuiTranscriptSink } from "../tui/runtime-log.js";
import { formatFirstRoutePresetForUser, formatUnboundRoutePolicyForUser } from "../serve-wizard.js";
import { printRuntimeSummary } from "./formatters.js";
import { waitForShutdownSignal } from "./prompts.js";
import { formatCodexStatusForCli } from "./summary.js";
import { isChannelGroupReceiveEnabled } from "../actions/channel-actions.js";

export async function startServeBridge(
  startup: PreparedServeStartup,
  plan: ServeChannelPlan,
  channelActions: ChannelActions,
  display: { tui?: boolean } = {},
): Promise<void> {
  const adapters = channelActions.createRuntimeAdapters();
  if (adapters.length === 0) {
    throw new Error("未发现可启动的渠道。请先运行 chat-codex，在“管理渠道”里添加并启用微信账号或飞书机器人。");
  }
  const runtimeLogs = display.tui ? new RuntimeLogStore() : undefined;
  const logger = runtimeLogs ? new RuntimeTuiLogger(runtimeLogs) : new ConsoleLogger(false);
  const codex = createRealCodexAdapter(startup);
  const contextRefresh = startup.contextRefresh ?? channelActions.configStore.getContextRefreshDefaults();
  startup.contextRefresh = contextRefresh;
  const state = new FileStateStore({rootDir:channelActions.configStore.bridgeDir});
  const bridge = new Bridge({
    channels: new ChannelRegistry({ channels: adapters, logger }),
    codex,
    state,
    reminders:startup.adapterMode === "exec" ? undefined : {
      file: reminderFile(channelActions.configStore.bridgeDir),
      enabled:d=>state.currentPairing(d.routeKey)?.trustedAt === d.pairing && channelActions.reminderEnabled(d),
    },
    logger,
    transcript: runtimeLogs ? new RuntimeTuiTranscriptSink(runtimeLogs) : new ConsoleTranscriptSink(),
    cwd: startup.cwd,
    initialRouteBinding: plan.initialRouteBinding,
    unboundRoutePolicy: plan.unboundRoutePolicy,
    progressMode: startup.progressMode,
    contextRefresh: { defaultPolicy: contextRefresh },
    routeTrustMode: "real_channels",
    channelCapabilities: {
      setGroupEnabled: (channelId, enabled) => {
        const updated = channelActions.setChannelGroupEnabled(channelId, enabled);
        if (!updated) return { ok: false, message: `没有找到这个渠道实例：${channelId}` };
        const adapter = adapters.find((item) => item.id === channelId) as { setGroupEnabled?: (next: boolean) => void } | undefined;
        adapter?.setGroupEnabled?.(isChannelGroupReceiveEnabled(updated));
        return { ok: true, enabled: isChannelGroupReceiveEnabled(updated) };
      },
    },
    turnScheduler: startup.maxConcurrentTurns ? new LimitedTurnScheduler(startup.maxConcurrentTurns) : undefined,
  });

  await bridge.start();
  try {
    if (runtimeLogs) {
      const { runRuntimeLogTui } = await import("../tui/run-runtime-log.js");
      runtimeLogs.add("system", "Bridge", "多渠道 Codex 中间件已启动，正在等待微信 / 飞书消息。");
      if (startup.codexStatus) runtimeLogs.add("system", "Codex", formatCodexStatusForCli(startup.codexStatus));
      runtimeLogs.add("system", "渠道", adapters.map((adapter) => adapter.id).join(", "));
      runtimeLogs.add("system", "本机日志", `${logDirectory()} · chat-codex logs --last`);
      runtimeLogs.add("system", "退出", "按 Ctrl+C 停止服务。");
      await runRuntimeLogTui({
        title: `${chatCodexTitle()} 运行中`,
        reminders:bridge.reminderPanel(),
        channels: adapters.map((adapter) => adapter.id),
        cwd: startup.cwd,
        policy: startup.policy,
        routePolicy: formatUnboundRoutePolicyForUser(plan.unboundRoutePolicy),
        codexStatus: startup.codexStatus,
      }, runtimeLogs);
    } else {
      printRuntimeSummary("多渠道 Codex 中间件", startup, { progressDisabled: true });
      console.log(`- 已启动渠道: ${adapters.map((adapter) => adapter.id).join(", ")}`);
      console.log(`- 新聊天策略: ${formatUnboundRoutePolicyForUser(plan.unboundRoutePolicy)}`);
      if (plan.firstRouteBindingChoice) {
        console.log(`- 首个微信私聊: ${formatFirstRoutePresetForUser(plan.firstRouteBindingChoice, plan.initialSessionId, plan.initialSessionTitle)}`);
      }
      await waitForShutdownSignal();
    }
  } finally {
    await bridge.stop();
  }
}

export function createRealCodexAdapter(startup: PreparedServeStartup): CodexAdapter {
  if (startup.codexStatus && !startup.codexStatus.available) {
    throw new Error(`Codex 不可用: ${startup.codexStatus.error ?? "unknown error"}`);
  }
  const runPolicy = startup.policy;
  if (startup.adapterMode === "exec") {
    if (runPolicy.permissionMode === "approve-for-me") {
      throw new Error("Codex exec 不支持 Approve for me，请切换到 app-server 或使用审批模式。");
    }
    return new ExecCodexAdapter({ runPolicy, codexCommand: startup.codexStatus?.command });
  }
  return new AppServerCodexAdapter({ runPolicy, codexCommand: startup.codexStatus?.command });
}
