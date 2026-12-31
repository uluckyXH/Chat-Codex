import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { SessionChoices } from "../actions/binding-actions.js";
import type { LauncherActions, LauncherDashboard, PairingRouteSummary } from "../actions/launcher-actions.js";
import { SESSION_SELECT_PAGE_SIZE, sessionPage as buildSessionPage } from "./session-pagination.js";
import type { Flash, Screen } from "./types.js";
import { useSearch } from "./search.js";
import { screenIs } from "./types.js";
import { homeKeys, maxSelectableIndex, weixinAutoCheckIntervalMs } from "./navigation.js";

export interface TuiConfirm {
  message: string;
  yes: () => void | Promise<void>;
}

export type BindingItem =
  | { kind: "route"; binding: LauncherDashboard["bindings"][number] }
  | { kind: "pending"; pending: LauncherDashboard["pendingBindings"][number] };

export interface ChatCodexTuiController {
  screen: Screen;
  setScreen: Dispatch<SetStateAction<Screen>>;
  dashboard: LauncherDashboard | undefined;
  setDashboard: Dispatch<SetStateAction<LauncherDashboard | undefined>>;
  loading: boolean;
  setLoading: Dispatch<SetStateAction<boolean>>;
  selected: number;
  setSelected: Dispatch<SetStateAction<number>>;
  sessionPageIndex: number;
  setSessionPageIndex: Dispatch<SetStateAction<number>>;
  channelCursor: number;
  setChannelCursor: Dispatch<SetStateAction<number>>;
  flash: Flash;
  setFlash: Dispatch<SetStateAction<Flash>>;
  confirm: TuiConfirm | undefined;
  setConfirm: Dispatch<SetStateAction<TuiConfirm | undefined>>;
  manualValue: string;
  setManualValue: Dispatch<SetStateAction<string>>;
  channels: LauncherDashboard["channels"];
  bindings: LauncherDashboard["bindings"];
  pendingBindings: LauncherDashboard["pendingBindings"];
  pairings: PairingRouteSummary[];
  bindingItems: BindingItem[];
  currentChannel: LauncherDashboard["channels"][number] | undefined;
  currentBinding: LauncherDashboard["bindings"][number] | undefined;
  currentPairing: PairingRouteSummary | undefined;
  refresh(message?: string): Promise<void>;
  sessionChoices: SessionChoices | undefined;
  search: ReturnType<typeof useSearch>;
  searchCount: number | undefined;
  getMaxSelectableIndex(): number;
  moveSessionPage(delta: number): boolean;
  openAddWeixinLogin(): Promise<void>;
  checkWeixinLoginResult(): Promise<void>;
  cancelWeixinLogin(): void;
}

export function useChatCodexTuiController(actions: LauncherActions): ChatCodexTuiController {
  const [screen, setScreen] = useState<Screen>({ name: "home" });
  const [dashboard, setDashboard] = useState<LauncherDashboard>();
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState(0);
  const [sessionPageIndex, setSessionPageIndex] = useState(0);
  const [channelCursor, setChannelCursor] = useState(0);
  const [flash, setFlash] = useState<Flash>({ kind: "info", message: "" });
  const [confirm, setConfirm] = useState<TuiConfirm>();
  const [manualValue, setManualValue] = useState("");
  const weixinLoginRequest = useRef(0);
  const weixinLoginCheckInFlight = useRef(false);
  const channels = dashboard?.channels ?? [];
  const search = useSearch();
  const bindings = (dashboard?.bindings ?? []).filter((item) => screen.name !== "bindings" ||
    search.matches(item.label, item.route.routeKey, item.activeSession?.title, item.activeSession?.id));
  const pendingBindings = (dashboard?.pendingBindings ?? []).filter((item) => screen.name !== "bindings" ||
    search.matches(item.label, item.id, item.binding.type === "existing" ? item.binding.sessionId : undefined));
  const pairings = (dashboard?.pairing.routes ?? []).filter((item) => screen.name !== "pairing" ||
    search.matches(item.label, item.route.routeKey, item.trusted ? "已信任" : "待配对"));
  // One snapshot for drawing, paging and activating a row. Never re-read the
  // session index between displaying a choice and handling its number key.
  const snapshot = useMemo(() => {
    const target = screen.name === "sessionSelect" ? screen.target :
      screen.name === "weixinBinding" ? { kind: "weixinPrimary", channelId: screen.channelId } as const : undefined;
    if (!target) return;
    if (target.kind === "route") return actions.listSessionChoices(target.routeKey);
    const channel = dashboard?.channels.find((item) => item.record.id === target.channelId);
    return channel && actions.listWeixinPrimaryChoices(channel.record);
  }, [actions, dashboard, screen]);
  const sessionChoices = snapshot && search.query ? {
    selectable: snapshot.selectable.filter((item) => search.matches(item.title, item.id, item.shortId)),
    unavailable: snapshot.unavailable.filter((item) => search.matches(item.title, item.id, item.shortId, item.ownerLabel)),
  } : snapshot;
  const searchCount = screen.name === "bindings" ? bindings.length + pendingBindings.length :
    screen.name === "pairing" ? pairings.length : sessionChoices?.selectable.length;

  const refresh = async (message?: string): Promise<void> => {
    setLoading(true);
    try {
      setDashboard(await actions.getDashboard());
      if (message) setFlash({ kind: "success", message });
    } catch (error) {
      setFlash({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (screen.name === "channels" && selected < channels.length) {
      setChannelCursor(selected);
    }
  }, [channels.length, screen.name, selected]);

  useEffect(() => {
    setChannelCursor((value) => Math.min(value, Math.max(0, channels.length - 1)));
  }, [channels.length]);

  const bindingItems: BindingItem[] = [
    ...bindings.map((binding) => ({ kind: "route" as const, binding })),
    ...pendingBindings.map((pending) => ({ kind: "pending" as const, pending })),
  ];
  const currentChannel = screen.name === "channelDetail" || screen.name === "channelRename"
    ? channels.find((item) => item.record.id === screen.channelId)
    : undefined;
  const currentBinding = screen.name === "bindingDetail"
    ? actions.getBinding(screen.routeKey)
    : undefined;
  const currentPairing = screen.name === "pairingDetail"
    ? pairings.find((item) => item.route.routeKey === screen.routeKey) ?? actions.getPairingRoute(screen.routeKey)
    : undefined;

  const getMaxSelectableIndex = (): number => {
    if (screen.name === "sessionSelect") {
      const page = buildSessionPage(sessionChoices?.selectable ?? [], sessionPageIndex);
      return Math.max(0, page.items.length - 1);
    }
    if (screen.name === "weixinBinding") {
      const page = buildSessionPage(sessionChoices?.selectable ?? [], sessionPageIndex);
      return Math.max(0, page.items.length + 3 - 1);
    }
    if (screen.name === "pairing") return Math.max(0, pairings.length - 1);
    if (screen.name === "pairingDetail") return currentPairing?.trusted ? 2 : 1;
    if (screen.name === "bindingDetail" && currentBinding?.trusted === false) return 1;
    if (screen.name === "bindingDetail" && actions.supportsGroupManagement(screen.routeKey)) return 5;
    return maxSelectableIndex(screen, channels, bindingItems.length);
  };

  const moveSessionPage = (delta: number): boolean => {
    if (screen.name !== "sessionSelect" && screen.name !== "weixinBinding") return false;
    if (!sessionChoices) return true;
    const choices = sessionChoices;
    const currentPage = buildSessionPage(choices.selectable, sessionPageIndex);
    const nextPage = buildSessionPage(choices.selectable, currentPage.page + delta);
    const actionCount = screen.name === "weixinBinding" ? 3 : 0;
    if (nextPage.page === currentPage.page) return true;
    const selectedActionIndex = selected >= currentPage.items.length ? selected - currentPage.items.length : undefined;
    const nextMax = Math.max(0, nextPage.items.length + actionCount - 1);
    setSessionPageIndex(nextPage.page);
    if (selectedActionIndex !== undefined) {
      setSelected(Math.min(nextPage.items.length + selectedActionIndex, nextMax));
    } else {
      setSelected(Math.min(selected, Math.max(0, nextPage.items.length - 1)));
    }
    return true;
  };

  const positions = useRef(new Map<string, { index: number; query: string }>());
  const previous = useRef<{ name: Screen["name"]; query: string; selected: number; empty: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    if (!dashboard) return;
    const last = previous.current;
    const empty = channels.length === 0;
    let query = search.query;
    const pageChanged = !last || last.name !== screen.name;
    if (pageChanged || (screen.name === "home" && last?.empty !== empty)) {
      if (last && ["home", "channels", "bindings", "pairing"].includes(last.name)) {
        positions.current.set(last.name, { index: last.selected, query: last.query });
      }
      if (last?.empty !== empty) positions.current.delete("home");
      const saved = positions.current.get(screen.name);
      const initial = screen.name === "home" && !empty ? homeKeys(false).length - 1 : screen.name === "weixinBinding"
        ? Math.min(snapshot?.selectable.length ?? 0, SESSION_SELECT_PAGE_SIZE) : 0;
      query = saved?.query ?? "";
      search.reset(query);
      setSelected(saved ? saved.index : initial);
      setSessionPageIndex(0);
      setManualValue("");
    } else if (last?.query !== search.query) {
      setSelected(0);
      setSessionPageIndex(0);
    } else if (selected > getMaxSelectableIndex()) {
      setSelected(getMaxSelectableIndex());
    }
    previous.current = { name: screen.name, selected, query, empty };
  });

  const openAddWeixinLogin = async (): Promise<void> => {
    const requestId = weixinLoginRequest.current + 1;
    weixinLoginRequest.current = requestId;
    setScreen({ name: "addWeixin" });
    setLoading(true);
    try {
      const login = await actions.startWeixinLogin();
      if (weixinLoginRequest.current !== requestId) return;
      setScreen({ name: "addWeixin", login });
      setFlash({ kind: "info", message: login.started.message });
    } catch (error) {
      if (weixinLoginRequest.current === requestId) {
        setFlash({ kind: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (weixinLoginRequest.current === requestId) setLoading(false);
    }
  };

  const checkWeixinLoginResult = async (): Promise<void> => {
    if (!screenIs("addWeixin", screen) || loading || weixinLoginCheckInFlight.current) return;
    const requestId = weixinLoginRequest.current;
    weixinLoginCheckInFlight.current = true;
    setLoading(true);
    try {
      const result = await actions.checkWeixinLogin();
      if (weixinLoginRequest.current !== requestId) return;
      if (result.state === "connected") {
        await refresh(result.message);
        setScreen({ name: "weixinBinding", channelId: result.channel.id });
        return;
      }
      setFlash({ kind: result.state === "failed" ? "error" : "info", message: result.message });
    } catch (error) {
      if (weixinLoginRequest.current === requestId) {
        setFlash({ kind: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (weixinLoginRequest.current === requestId) setLoading(false);
      weixinLoginCheckInFlight.current = false;
    }
  };

  useEffect(() => {
    if (screen.name !== "addWeixin" || !screen.login || loading) return undefined;
    const requestId = weixinLoginRequest.current;
    const timer = setTimeout(() => {
      if (weixinLoginRequest.current === requestId) void checkWeixinLoginResult();
    }, weixinAutoCheckIntervalMs());
    return () => clearTimeout(timer);
  }, [loading, screen]);

  const cancelWeixinLogin = (): void => {
    weixinLoginRequest.current += 1;
    const result = actions.cancelWeixinLogin();
    setFlash({ kind: "info", message: result.message });
    setLoading(false);
    setScreen({ name: "channels" });
  };

  return {
    screen,
    setScreen,
    dashboard,
    setDashboard,
    loading,
    setLoading,
    selected,
    setSelected,
    sessionPageIndex,
    setSessionPageIndex,
    channelCursor,
    setChannelCursor,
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
  };
}
