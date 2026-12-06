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
  alwaysOnTop: boolean;
  panelMode: PanelMode;
}
export type PanelMode = "expanded" | "collapsed";
export interface DesktopInstallation {
  agentType: string;
  name: string;
  installed: boolean;
  icon?: string;
}
export interface AgentDeckBridge {
  state(): Promise<DesktopState>;
  action(action: string, input: unknown): Promise<any>;
  installations(refresh?: boolean): Promise<DesktopInstallation[]>;
  openDesktop(instanceId: string): Promise<void>;
  bus(): Promise<Partial<Record<NativeSetupTarget, NativeSetupView>>>;
  chooseDirectory(): Promise<string | null>;
  onEvent(callback: (event: HubEvent) => void): () => void;
  window(action: "minimize" | "close"): Promise<void>;
  settings(values?: Partial<DesktopSettings>): Promise<DesktopSettings>;
}
declare global {
  interface Window {
    agentdeck: AgentDeckBridge;
  }
}
