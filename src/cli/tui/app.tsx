import React from "react";
import { Box, useApp, useInput } from "ink";
import { writeClipboardText as writeClipboardTextDefault } from "../../runtime/clipboard.js";
import type { ChatCodexTuiProps } from "./types.js";
import { SearchBar } from "./search.js";
import { ReminderView } from "./reminder-view.js";
import { HelpView } from "./views.js";
import { ConfirmBar, Footer } from "./ui-components.js";
import { renderTuiScreen } from "./screen-renderer.js";
import { useChatCodexTuiController } from "./use-chat-codex-tui-controller.js";
import { createTuiActions } from "./tui-actions.js";
import { handleTuiInput } from "./input-handlers.js";

export function ChatCodexTui({ actions, onDone, copyToClipboard = writeClipboardTextDefault }: ChatCodexTuiProps): React.JSX.Element {
  const { exit } = useApp();
  const {
    screen,
    setScreen,
    dashboard,
    setDashboard,
    loading,
    setLoading,
    selected,
    setSelected,
    sessionPageIndex,
    channelCursor,
    flash,
    setFlash,
    confirm,
    setConfirm,
    manualValue,
    setManualValue,
    channels,
    bindings,
    pendingBindings,
    pairings,
    bindingItems,
    currentChannel,
    currentBinding,
    currentPairing,
    refresh,
    sessionChoices,
    search,
    searchCount,
    getMaxSelectableIndex,
    moveSessionPage,
    openAddWeixinLogin,
    checkWeixinLoginResult,
    cancelWeixinLogin,
  } = useChatCodexTuiController(actions);

  const quit = (): void => {
    onDone({ start: false });
    exit();
  };

  const start = (): void => {
    if (!dashboard?.canStart.ok) return tuiActions.openNeedsAttention();
    onDone({ start: true });
    exit();
  };

  const goHome = (): void => setScreen({ name: "home" });

  const tuiActions = createTuiActions({
    actions,
    screen,
    dashboard,
    channels,
    setScreen,
    setDashboard,
    setLoading,
    setFlash,
    setConfirm,
    setManualValue,
    refresh,
  });
  const {
    submitFeishuValue,
    saveWorkdir,
    saveChannelName,
    bindSessionTarget,
  } = tuiActions;

  const back = (): void => {
    if (confirm) {
      setConfirm(undefined);
      return;
    }
    if (screen.name === "home") {
      quit();
      return;
    }
    if (screen.name === "addWeixin") {
      cancelWeixinLogin();
      return;
    }
    if (screen.name === "channelDetail" || screen.name === "channelRename" || screen.name === "addFeishu") {
      setScreen({ name: "channels" });
      return;
    }
    if (screen.name === "manualSession" || screen.name === "sessionSelect") {
      const target = screen.target;
      setScreen(target.kind === "route" ? { name: "bindingDetail", routeKey: target.routeKey } : { name: "weixinBinding", channelId: target.channelId });
      return;
    }
    if (screen.name === "bindingDetail") {
      setScreen({ name: "bindings" });
      return;
    }
    if (screen.name === "pairingDetail") {
      setScreen({ name: "pairing" });
      return;
    }
    if (screen.name === "workdirInput") {
      setScreen({ name: "workdir" });
      return;
    }
    if (screen.name === "contextRefresh" && screen.target.kind === "route") {
      setScreen({ name: "bindingDetail", routeKey: screen.target.routeKey });
      return;
    }
    if (screen.name === "permission" && screen.target.kind === "session") {
      setScreen({ name: "bindingDetail", routeKey: screen.target.routeKey });
      return;
    }
    goHome();
  };

  const [help, setHelp] = React.useState(false);
  const reminders = React.useMemo(() => screen.name === "reminders" ? actions.reminderPanel() : undefined, [actions, screen.name]);
  const onFailure = (error: unknown) => {
    setLoading(false);
    setFlash({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  };
  useInput((input, key) => {
    if (reminders) return;
    if (help) {
      if (key.escape || key.return || input === "?" || input === "q") setHelp(false);
      return;
    }
    if (!loading && !confirm && searchCount !== undefined && search.handle(input, key)) return;
    if (!dashboard && (key.escape || input === "q")) return quit();
    if (!dashboard && input !== "r") return;
    if (!loading && !confirm && input === "?" && !["addFeishu", "groupAccess", "workdirInput", "manualSession", "channelRename", "addWeixin"].includes(screen.name)) {
      setHelp(true);
      return;
    }
    if (!loading && !confirm && flash.message && screen.name !== "addWeixin" && screen.name !== "groupAccess") {
      setFlash({ kind: "info", message: "" });
    }
    void handleTuiInput({
      actions,
      screen,
      setScreen,
      loading,
      selected,
      setSelected,
      sessionPageIndex,
      channelCursor,
      confirm,
      setConfirm,
      channels,
      pairings,
      bindingItems,
      currentChannel,
      currentBinding,
      currentPairing,
      setFlash,
      refresh,
      sessionChoices,
      getMaxSelectableIndex,
      moveSessionPage,
      openAddWeixinLogin,
      checkWeixinLoginResult,
      copyToClipboard,
      back,
      goHome,
      quit,
      start,
      tuiActions,
    }, input, key).catch(onFailure);
  });

  if (reminders) return <ReminderView panel={reminders} close={goHome} launcher />;
  if (confirm) return <ConfirmBar message={confirm.message} />;
  const body = help ? <HelpView /> : renderTuiScreen({
    actions,
    screen,
    dashboard,
    channels,
    bindings,
    pendingBindings,
    currentChannel,
    currentBinding,
    currentPairing,
    channelCursor,
    loading,
    manualValue,
    selected,
    sessionPageIndex,
    setManualValue,
    setScreen,
    submitFeishuValue: async (value) => { if (!loading) await submitFeishuValue(value).catch(onFailure); },
    bindSessionTarget: async (target, id) => { if (!loading) await bindSessionTarget(target, id).catch(onFailure); },
    saveChannelName: async (id, value) => { if (!loading) await saveChannelName(id, value).catch(onFailure); },
    saveWorkdir: async (value) => { if (!loading) await saveWorkdir(value).catch(onFailure); },
    sessionChoices,
    pairings,
  });
  const footerContext = screen.name === "home" && channels.length === 0
    ? "firstRun"
    : screen.name === "channels" && channels.length === 0
      ? "emptyChannels"
      : undefined;

  return (
    <Box flexDirection="column">
      {body}
      {!help && searchCount !== undefined ? <SearchBar search={search} count={searchCount} /> : null}
      {!search.editing && (
        <Footer
          loading={loading}
          flash={help ? { kind: "info", message: "" } : flash}
          screen={help ? "help" : screen.name}
          context={footerContext}
        />
      )}
    </Box>
  );
}
