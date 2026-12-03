import type {
  AgentCapabilities,
  NativeSetupRuntime,
  NormalizedToolStep,
  NormalizedTurn,
  SessionMeta,
} from "@agentdeck/protocol";

export interface HistoryOutputRef {
  stepId: string;
  fingerprint: string;
}
export interface HistoryToolStep extends NormalizedToolStep {
  fingerprint: string;
  outputRef?: HistoryOutputRef;
}
export interface HistoryTurn extends NormalizedTurn {
  revision: string;
  externalTurnId: string;
  toolSteps: HistoryToolStep[];
}
export type HistoryEvent =
  | { type: "changed" | "removed" | "recovered"; externalSessionId?: string }
  | { type: "diagnostic"; message: string };
export interface HistoryScope {
  externalSessionIds: string[];
  workspaceCwd?: string;
}

/** Optional durable parser cache. Only the Hub implementation writes its SQLite database. */
export interface NativeHistoryCache {
  entry(
    key: string,
    version: number,
  ): { sourceRevision: string; metadata: import("./history/transcript.js").NativeSession } | undefined;
  load(key: string): Promise<unknown | undefined>;
  receipt(
    instanceId: string,
    key: string,
  ): { sourceRevision: string; metadataFingerprint: string } | undefined;
  reserve(): number;
  reference(sessionId: string, externalTurnId: string, step: HistoryToolStep): HistoryOutputRef | undefined;
  acknowledge(input: {
    key: string;
    instanceId: string;
    sessionId: string;
    sourceRevision: string;
    metadataFingerprint: string;
    save?: {
      version: number;
      ticket: number;
      metadata: import("./history/transcript.js").NativeSession;
      checkpoint: unknown;
      references: HistoryOutputRef[];
    };
  }): Promise<void>;
  invalidate(key: string): void;
}
export interface NativeHistoryRead {
  metadata: SessionMeta;
  turns: HistoryTurn[];
  /** Complete membership is available after a reset or a full checkpoint restore. */
  complete: boolean;
  /** True only when this instance has committed this exact source and metadata. */
  unchanged: boolean;
  acknowledge(sessionId: string): Promise<void>;
  invalidate(): void;
}

export interface HubMcpConnectionInfo {
  instanceId: string;
  token: string;
  runtimeFile: string;
  shimPath: string;
  nodePath: string;
}

export interface AdapterTurnRequest {
  runId: string;
  instanceId: string;
  sessionId: string;
  externalSessionId: string | null;
  cwd: string;
  prompt: string;
  model?: string;
  effort?: string;
  edit: boolean;
  profile: string;
  nativeOverrides: { slash_command?: string; extra?: Record<string, unknown> };
  signal: AbortSignal;
  hub?: HubMcpConnectionInfo;
}

export type AdapterTurnEvent =
  | { type: "text"; text: string }
  | { type: "tool"; step: NormalizedToolStep }
  | { type: "session"; externalSessionId: string }
  | { type: "native_turn"; externalTurnId: string }
  | { type: "selection"; model?: string; effort?: string }
  | { type: "files"; paths: string[] };

export interface AdapterTurnResult {
  externalSessionId: string;
  answer: string;
  model?: string;
  effort?: string;
  touchedFiles?: string[];
}

export interface AgentAdapter {
  readonly agentType: string;
  detectInstallation(): Promise<{
    installed: boolean;
    executablePath?: string;
    version?: string;
    issues?: string[];
  }>;
  discoverCapabilities(
    cwd: string,
    opts?: { model?: string; signal?: AbortSignal },
  ): Promise<AgentCapabilities>;
  startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void): Promise<AdapterTurnResult>;
  cancelTurn(runId: string, force?: boolean): Promise<void>;
  listSessions?(instanceId: string): Promise<SessionMeta[]>;
  readSessionMeta?(instanceId: string, sessionId: string): SessionMeta | undefined;
  readSessionTurns?(instanceId: string, sessionId: string): Promise<HistoryTurn[]>;
  configureHistoryCache?(cache: NativeHistoryCache): void;
  readNativeHistory?(instanceId: string, sessionId: string): Promise<NativeHistoryRead | undefined>;
  historyMetrics?(): Record<string, number>;
  workerMetrics?(): Record<string, number>;
  closeInstance?(instanceId: string): Promise<void>;
  closeSession?(instanceId: string, sessionId: string): Promise<void>;
  watchExternalChanges?(
    instanceId: string,
    onEvent: (event: HistoryEvent) => void,
    scope: HistoryScope,
  ): () => void;
  updateHistoryScope?(instanceId: string, scope: HistoryScope): void;
  refreshHubMcp?(removed?: boolean): Promise<NativeSetupRuntime>;
  dispose?(): Promise<void>;
}
