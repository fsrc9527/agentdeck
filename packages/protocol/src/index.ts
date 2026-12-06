import { z } from "zod";

export type * from "./worktrees.js";

export const hubRoles = ["off", "read_only", "worker", "master"] as const;
export type HubRole = (typeof hubRoles)[number];
export type TaskStatus =
  | "queued"
  | "waiting_approval"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "disconnected";
export const terminalStatuses = new Set<TaskStatus>([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "disconnected",
]);
export interface HistorySyncStatus {
  state: "syncing" | "ready" | "error";
  sessions: number;
  error?: string;
  syncedAt?: string;
}
export interface RecentAgentInstance {
  instanceId: string;
  agentType: string;
  displayName: string;
  workspaceCwd: string;
  lastActivityAt: string;
}
export const nativeSetupTargets = [
  "antigravity",
  "codex",
  "claude-code",
  "opencode",
  "qoder-cn",
  "dsh",
  "workbuddy",
  "zcode",
] as const;
export type NativeSetupTarget = (typeof nativeSetupTargets)[number];
export function isNativeSetupTarget(agentType: string): agentType is NativeSetupTarget {
  return (nativeSetupTargets as readonly string[]).includes(agentType);
}
export interface NativeSetupRuntime {
  state: "connected" | "reload_required" | "error" | "removed";
  message: string;
  toolCount?: number;
  checkedAt: string;
}
export interface NativeSetupView {
  target: NativeSetupTarget;
  installed: boolean;
  instanceId: string | null;
  selectedInstanceId: string | null;
  configPath: string;
  configPaths: string[];
  skillPath?: string;
  bindingPath: string;
  backupDirectory: string;
  conflict: string | null;
  connectionStatus: "uninstalled" | "connected" | "closed" | "off" | "conflict";
  canInstall: boolean;
  runtime?: NativeSetupRuntime;
  verifiedAt?: string;
}

export interface AgentInstanceSummary {
  instanceId: string;
  agentType: string;
  displayName: string;
  status: "idle" | "running" | "waiting_approval" | "error";
  hubRole: HubRole;
  workspaceCwd: string | null;
  activeSessionId: string | null;
  activeSessionTitle: string | null;
  openTabCount: number;
  runningTaskCount: number;
  currentModel: string | null;
  currentEffort: string | null;
  supportsMultiSession: boolean;
  lastActivityAt: string;
  historySync?: HistorySyncStatus;
}

export interface SessionMeta {
  sessionId: string;
  instanceId: string;
  externalSessionId: string | null;
  title: string;
  cwd: string;
  origin: "manual" | "hub_dispatch" | "external_sync";
  parentTaskId: string | null;
  isTabOpen: boolean;
  currentModel: string | null;
  currentEffort: string | null;
  editEnabled: boolean;
  status: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface NormalizedToolStep {
  stepId: string;
  toolName: string;
  kind: "read" | "search" | "edit" | "command" | "browser" | "mcp" | "other";
  target?: string;
  status: "running" | "ok" | "error" | "cancelled";
  outputPreview?: string;
  outputFull?: string;
  error?: string;
  revision?: string;
}

export interface NormalizedTurn {
  turnId: string;
  sessionId: string;
  index: number;
  role: "user" | "assistant" | "system";
  source: "human" | "hub_dispatch" | "external_sync";
  dispatchedBy?: string;
  model?: string | null;
  effort?: string | null;
  status: string;
  summary: string;
  text: string;
  toolSteps: NormalizedToolStep[];
  touchedFiles: string[];
  startedAt: string;
  endedAt?: string;
}

export interface AgentCapabilities {
  agentType: string;
  supportsMultiSession: boolean;
  supportsStreaming: boolean;
  supportsCancel: boolean;
  supportsModelSwitchOnResume: boolean;
  supportsPermissionChangeOnResume: boolean;
  supportsMcpInjection: boolean;
  models: Array<{
    id: string;
    displayName: string;
    isDefault?: boolean;
    efforts: string[];
    defaultEffort?: string;
  }>;
  permissionModes: Array<"read_only" | "edit" | "plan" | "full">;
  executionProfiles: Record<string, { description: string; nativeMapping: string }>;
  slashCommands: Array<{
    command: string;
    description: string;
    triggerMechanism: "prompt_prefix" | "acp_mode" | "api_field" | "ui_bridge";
  }>;
  diagnostics?: string[];
}

export interface DispatchTask {
  task_id: string;
  caller_instance_id: string;
  target_instance_id: string;
  target_session_id: string;
  call_chain: string[];
  depth: number;
  prompt: string;
  cwd: string;
  source_cwd: string;
  isolation: "shared" | "git_worktree";
  worktree_id: string | null;
  requested_model: string | null;
  resolved_model: string | null;
  requested_effort: string | null;
  resolved_effort: string | null;
  edit_requested: boolean;
  approval_status: "not_required" | "pending" | "approved" | "denied";
  execution_profile: string;
  native_overrides: { slash_command?: string; extra?: Record<string, unknown> };
  status: TaskStatus;
  answer: string;
  error: string | null;
  touched_files: string[];
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  timeout_seconds: number;
  tool_count?: number;
  latest_step?: Omit<NormalizedToolStep, "outputFull">;
}

export class HubError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly hint = "",
  ) {
    super(message);
  }
}

export interface SnapshotTurn extends NormalizedTurn {
  revision: number;
  text_revision: number;
  tools_revision: number;
  text_offset: number;
  text_total_bytes: number;
  next_text_offset: number | null;
  tool_step_count: number;
  next_step_offset: number | null;
  truncated: boolean;
}

export function errorResult(error: unknown) {
  if (error instanceof HubError)
    return { ok: false as const, code: error.code, message: error.message, hint: error.hint };
  if (error instanceof z.ZodError)
    return {
      ok: false as const,
      code: "INVALID_ARGUMENT",
      message: z.prettifyError(error),
      hint: "Check the tool input schema.",
    };
  return {
    ok: false as const,
    code: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
    hint: "Inspect the local diagnostic panel.",
  };
}

const id = z.string().trim().min(1).max(240);
const selection = z.string().trim().min(1).max(160).optional();
const waitMode = z.enum(["async", "sync"]).default("async");
const dispatch = z
  .object({
    instance_id: id,
    prompt: z.string().min(1).max(100000),
    target: z
      .object({
        strategy: z.enum(["spawn_tab", "active_session", "resume_session"]).default("spawn_tab"),
        session_id: id.optional(),
        tab_title: z.string().trim().max(120).optional(),
      })
      .strict()
      .default({ strategy: "spawn_tab" }),
    cwd: z.string().min(1).optional(),
    model: selection,
    effort: selection,
    edit: z.boolean().default(false),
    execution_profile: z
      .enum(["default", "quick", "deep", "plan_first", "autonomous_goal"])
      .default("default"),
    native_overrides: z
      .object({ slash_command: selection, extra: z.record(z.string(), z.unknown()).optional() })
      .strict()
      .default({}),
    wait_mode: waitMode,
    timeout_seconds: z.number().int().min(10).max(1800).default(300),
    context_refs: z.array(z.string().max(500)).max(12).default([]),
    isolation: z.enum(["shared", "git_worktree"]).optional(),
  })
  .strict();

export const toolSchemas = {
  hub_list_agents: z
    .object({ include_self: z.boolean().default(true), include_tabs: z.boolean().default(false) })
    .strict(),
  hub_inspect_capabilities: z
    .object({ instance_id: id, model: selection, refresh: z.boolean().default(false) })
    .strict(),
  hub_get_snapshot: z
    .object({
      instance_id: id,
      session_id: id.optional(),
      detail_level: z.enum(["overview", "turns", "raw_step"]).default("overview"),
      last_n_turns: z.number().int().min(1).max(30).default(6),
      before_turn_index: z.number().int().positive().optional(),
      turn_id: id.optional().describe("Select a single turn to page its text or tool list."),
      text_offset: z
        .number()
        .int()
        .min(0)
        .max(1000000000)
        .default(0)
        .describe("UTF-8 byte cursor: use next_text_offset from a single-turn page."),
      step_offset: z
        .number()
        .int()
        .min(0)
        .max(10000000)
        .default(0)
        .describe("Use next_step_offset with the returned turn_id."),
      session_offset: z.number().int().min(0).max(1000000).default(0),
      step_id: id.optional(),
      step_field: z
        .enum(["output", "error"])
        .default("output")
        .describe("For raw_step, choose output or the full error record."),
      output_offset: z
        .number()
        .int()
        .min(0)
        .max(1000000000)
        .default(0)
        .describe("UTF-8 byte cursor: use next_output_offset to continue the selected raw_step field."),
      max_chars: z
        .number()
        .int()
        .min(1000)
        .max(40000)
        .default(12000)
        .describe("Readable text/output budget. Pagination metadata is additional."),
    })
    .strict(),
  hub_search_context: z
    .object({
      query: z.string().trim().min(1).max(500),
      instance_ids: z.array(id).max(50).optional(),
      limit: z.number().int().min(1).max(50).default(10),
    })
    .strict(),
  hub_dispatch: dispatch,
  hub_wait_tasks: z
    .object({
      task_ids: z.array(id).min(1).max(50),
      wait_for: z.enum(["all", "any"]).default("all"),
      timeout_seconds: z.number().min(0).max(60).default(30),
      max_chars: z.number().int().min(500).max(40000).default(12000),
    })
    .strict(),
  hub_control_task: z
    .object({
      task_id: id,
      action: z.enum(["status", "cancel", "follow_up"]),
      prompt: z.string().min(1).max(100000).optional(),
      model: selection,
      effort: selection,
      wait_mode: waitMode,
    })
    .strict(),
  hub_post_board: z
    .object({
      channel: id,
      key: id,
      title: z.string().min(1).max(240),
      content: z.string().max(100000),
      tags: z.array(z.string().max(80)).max(30).default([]),
    })
    .strict(),
  hub_read_board: z
    .object({
      channel: id.optional(),
      key: id.optional(),
      limit: z.number().int().min(1).max(100).default(20),
    })
    .strict(),
};

export type ToolName = keyof typeof toolSchemas;
export type DispatchInput = z.infer<typeof dispatch>;
export type SnapshotInput = z.infer<typeof toolSchemas.hub_get_snapshot>;
export interface HubIdentity {
  instanceId: string;
  taskId?: string;
  callChain?: string[];
  admin?: boolean;
}
export interface HubEvent {
  sequence: number;
  type: string;
  instanceId?: string;
  sessionId?: string;
  taskId?: string;
  data?: unknown;
}
