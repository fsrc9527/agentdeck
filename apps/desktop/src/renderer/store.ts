import { create } from "zustand";
import type {
  AgentInstanceSummary,
  DispatchTask,
  HubRole,
  NativeSetupTarget,
  NativeSetupView,
} from "@agentdeck/protocol";
import type { DesktopInstallation, DesktopSettings, DesktopState } from "../preload/types.js";

export const activeStatuses = new Set(["queued", "running", "waiting_approval"]);
export const taskStatusNames: Record<DispatchTask["status"], string> = {
  queued: "排队中",
  waiting_approval: "待审批",
  running: "进行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已停止",
  timed_out: "超时",
  disconnected: "已断开",
};
export const agentNames: Record<string, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
  "claude-code": "Claude",
  opencode: "OpenCode",
  "qoder-cn": "Qoder CN",
  dsh: "DeepSeek Harness",
  workbuddy: "WorkBuddy",
  zcode: "ZCode",
  mock: "Mock",
};
type CenterTab = "activity" | "board" | "changes" | "history";

interface AppState {
  data: DesktopState;
  installations: DesktopInstallation[];
  detecting: boolean;
  bus: Partial<Record<NativeSetupTarget, NativeSetupView>>;
  selectedAgent: string | null;
  error: string | null;
  settings: DesktopSettings;
  centerOpen: boolean;
  centerTab: CenterTab;
  newApprovalId: string | null;
  historyTarget: { instanceId: string; sessionId?: string } | null;
  dialog: "open" | "settings" | "member" | "dispatch" | null;
  busFocusTarget: NativeSetupTarget | null;
  memberId: string | null;
  dispatchTarget: { instanceId: string; sessionId?: string } | null;
  reviewWorktreeId: string | null;
  refresh(): Promise<void>;
  action(action: string, input: unknown): Promise<any>;
  detectInstallations(refresh?: boolean): Promise<void>;
  openDesktop(id: string): Promise<void>;
  setSelected(id: string): void;
  showHistory(instanceId: string, sessionId?: string): void;
  setError(error: string | null): void;
}

export function busStatus(agent: AgentInstanceSummary, view?: NativeSetupView) {
  if (agent.hubRole === "off") return { tone: "idle", label: "独立工作" };
  if (
    view?.instanceId === agent.instanceId &&
    view.connectionStatus === "connected" &&
    view.runtime?.state === "connected" &&
    view.verifiedAt
  )
    return { tone: "ready", label: "协作总线已连通" };
  return {
    tone: "pending",
    label: view?.conflict || (view?.installed ? "等待 Desktop 加载协作工具" : "协作总线待启用"),
  };
}
export const roleNames: Record<HubRole, string> = {
  off: "未分配",
  read_only: "观察",
  worker: "Worker",
  master: "Master",
};

export const useDeck = create<AppState>((set, get) => ({
  data: { agents: [], recentInstances: [], sessions: [], tasks: [], worktrees: [], board: [], sequence: -1 },
  installations: [],
  detecting: false,
  bus: {},
  selectedAgent: null,
  error: null,
  settings: { theme: "system", alwaysOnTop: true, panelMode: "expanded" },
  centerOpen: false,
  centerTab: "activity",
  newApprovalId: null,
  historyTarget: null,
  dialog: null,
  busFocusTarget: null,
  memberId: null,
  dispatchTarget: null,
  reviewWorktreeId: null,
  async refresh() {
    try {
      const data = await window.agentdeck.state(),
        previous = get();
      if (data.sequence < previous.data.sequence) return;
      const known = new Set(
        previous.data.tasks.filter((task) => task.status === "waiting_approval").map((task) => task.task_id),
      );
      const newApproval = data.tasks.find(
        (task) => task.status === "waiting_approval" && !known.has(task.task_id),
      );
      set({
        data,
        selectedAgent: data.agents.some((agent) => agent.instanceId === previous.selectedAgent)
          ? previous.selectedAgent
          : (data.agents[0]?.instanceId ?? null),
        ...(newApproval
          ? ({ centerOpen: true, centerTab: "activity", newApprovalId: newApproval.task_id } as const)
          : {}),
      });
    } catch (error) {
      set({ error: message(error) });
    }
  },
  async action(action, input) {
    try {
      const result = await window.agentdeck.action(action, input);
      await get().refresh();
      return result;
    } catch (error) {
      set({ error: message(error) });
      throw error;
    }
  },
  async detectInstallations(refresh) {
    if (get().detecting) return;
    set({ detecting: true });
    try {
      set({ installations: await window.agentdeck.installations(refresh) });
    } catch (error) {
      set({ error: message(error) });
    } finally {
      set({ detecting: false });
    }
  },
  async openDesktop(id) {
    try {
      await window.agentdeck.openDesktop(id);
    } catch (error) {
      set({ error: message(error) });
    }
  },
  setSelected(id) {
    set({ selectedAgent: id });
  },
  showHistory(instanceId, sessionId) {
    set({ centerOpen: true, centerTab: "history", historyTarget: { instanceId, sessionId } });
  },
  setError: (error) => set({ error }),
}));

export function message(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, "")
    : String(error);
}
export function subscribeToHub() {
  let refreshTimer: ReturnType<typeof setTimeout> | undefined,
    busRevision = 0,
    active = true;
  const refreshBus = async () => {
    const revision = ++busRevision;
    try {
      const bus = await window.agentdeck.bus();
      if (active && revision === busRevision) useDeck.setState({ bus });
    } catch (error) {
      if (active) useDeck.getState().setError(message(error));
    }
  };
  const settings = (settings: DesktopSettings) => {
    document.documentElement.dataset.theme = settings.theme;
    useDeck.setState({ settings });
  };
  void useDeck.getState().refresh();
  void useDeck.getState().detectInstallations();
  void refreshBus();
  void window.agentdeck.settings().then(settings);
  const unsubscribe = window.agentdeck.onEvent((event) => {
    if (event.type === "settings") {
      settings(event.data as DesktopSettings);
      return;
    }
    if (event.type === "navigate" && event.instanceId) useDeck.getState().setSelected(event.instanceId);
    if (event.type === "setup" || event.type === "role" || event.type === "registry") void refreshBus();
    if (event.type === "disconnected") {
      useDeck.getState().setError("协作服务已断开，请重新打开 AgentDeck。");
      return;
    }
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void useDeck.getState().refresh();
    }, 45);
  });
  return () => {
    active = false;
    unsubscribe();
    clearTimeout(refreshTimer);
  };
}
