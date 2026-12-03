import type {
  AgentInstanceSummary,
  DispatchTask,
  HubEvent,
  NativeSetupTarget,
  NativeSetupView,
  RecentAgentInstance,
  SessionMeta,
  WorktreeSummary,
} from "@agentdeck/protocol";
import type {
  Rectangle,
  NativeDockMode,
  NativeWindow,
  NativeWindowIdentity,
  NativeDockView,
} from "@agentdeck/win-dock/types";

export type NativeWindowRequest =
  | { action: "state" }
  | { action: "list"; instanceId: string; all?: boolean }
  | {
      action: "attach";
      instanceId: string;
      window: NativeWindowIdentity;
      mode?: NativeDockMode;
      allowOther?: boolean;
    }
  | { action: "detach" | "activate" | "select" | "cancel_capture"; instanceId: string }
  | { action: "capture"; instanceId: string; launch?: boolean }
  | { action: "mode"; instanceId: string; mode?: NativeDockMode }
  | { action: "layout"; instanceId: string | null; rectangle?: NativeViewport; visible: boolean };

export interface NativeViewport extends Rectangle {
  rightInset: number;
  bottomInset: number;
}
export interface CaptureStatus {
  state: "searching" | "launching" | "missing";
  message?: string;
}
export interface NativeWindowsState {
  supported: boolean;
  error?: string;
  bindings: NativeDockView[];
  captures: Record<string, CaptureStatus>;
  icons: Record<string, string>;
  windows?: NativeWindow[];
}

export interface DesktopState {
  agents: AgentInstanceSummary[];
  recentInstances: RecentAgentInstance[];
  sessions: SessionMeta[];
  tasks: DispatchTask[];
  worktrees: WorktreeSummary[];
  board: Array<{
    id: string;
    channel: string;
    key: string;
    title: string;
    content: string;
    author_instance_id: string;
    updated_at: string;
  }>;
  sequence: number;
}
export interface DesktopSettings {
  theme: "system" | "dark" | "light";
  autoLaunchDesktop: boolean;
}
export interface DesktopInstallation {
  agentType: string;
  name: string;
  installed: boolean;
  icon?: string;
}
export interface AgentDeckBridge {
  nativeWindows(input: NativeWindowRequest): Promise<NativeWindowsState>;
  state(): Promise<DesktopState>;
  action(action: string, input: unknown): Promise<any>;
  installations(): Promise<DesktopInstallation[]>;
  bus(): Promise<Partial<Record<NativeSetupTarget, NativeSetupView>>>;
  chooseDirectory(): Promise<string | null>;
  onEvent(callback: (event: HubEvent) => void): () => void;
  window(action: "minimize" | "maximize" | "close" | "show"): Promise<void>;
  settings(values?: Partial<DesktopSettings>): Promise<DesktopSettings>;
}
declare global {
  interface Window {
    agentdeck: AgentDeckBridge;
  }
}
