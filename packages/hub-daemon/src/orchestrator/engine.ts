import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import type { AgentAdapter, AdapterTurnEvent, HubMcpConnectionInfo } from "@agentdeck/adapters";
import {
  HubError,
  terminalStatuses,
  type AgentCapabilities,
  type DispatchInput,
  type DispatchTask,
  type HubIdentity,
  type TaskStatus,
  type ConflictResolution,
  type ReviewSide,
} from "@agentdeck/protocol";
import { Store, now } from "../db/store.js";
import { redactText } from "../db/redact.js";
import { ActiveRegistry, workspace } from "../registry/active.js";
import { WorktreeService } from "../worktrees/service.js";

interface LiveTask {
  controller: AbortController;
  done: Promise<void>;
  adapter: AgentAdapter;
  stopStatus?: TaskStatus;
  stopReason?: string;
  turnId: string;
  lockRoot: string;
  lockWrites: boolean;
}
export interface EngineOptions {
  maxConcurrent?: number;
  maxPerAgent?: number;
  maxDepth?: number;
  safetyPolicy?: "ask_each_time" | "auto_in_workspace" | "yolo_master";
  hubConfig?: Omit<HubMcpConnectionInfo, "instanceId" | "token">;
  worktreeDirectory?: string;
}

export class TaskEngine extends EventEmitter {
  readonly live = new Map<string, LiveTask>();
  readonly capabilityCache = new Map<string, { expires: number; value: AgentCapabilities }>();
  private readonly approvedSessions = new Set<string>();
  private readonly prompts = new Map<string, string>();
  private readonly sessionContexts = new Map<string, { model: string | null; effort: string | null }>();
  private pumping = false;
  private stopping = false;
  readonly worktrees?: WorktreeService;
  private readonly maintenance = new Map<string, string>();
  private readonly maintenanceWaiters = new Set<Promise<void>>();
  private readonly liveDiffs = new Map<string, Promise<void>>();
  constructor(
    readonly store: Store,
    readonly registry: ActiveRegistry,
    readonly options: EngineOptions = {},
  ) {
    super();
    if (options.worktreeDirectory) this.worktrees = new WorktreeService(store, options.worktreeDirectory);
  }

  async worktreeAction(
    action: "preview" | "changes" | "view" | "content" | "resolve" | "merge" | "remove",
    input: {
      worktreeId?: string;
      reviewId?: string;
      revision?: number;
      path?: string;
      side?: ReviewSide;
    } & Partial<ConflictResolution>,
  ) {
    const service = this.worktrees;
    if (!service)
      throw new HubError("WORKTREE_UNAVAILABLE", "Isolated workspaces are unavailable in this Hub.");
    const record = input.worktreeId
      ? service.record(input.worktreeId)
      : service.reviewWorktree(input.reviewId!);
    if (!record) throw new HubError("WORKTREE_NOT_FOUND", "This workspace does not exist.");
    const guard = () => {
      if (this.stopping) throw new HubError("HUB_SHUTTING_DOWN", "The Hub is shutting down.");
      this.registry.requireOpen(record.instanceId);
    };
    guard();
    if (action === "view") {
      const value = await service.view(input.reviewId!);
      guard();
      return value;
    }
    if (action === "content") {
      const value = await service.content(input.reviewId!, input.path!, input.side!);
      guard();
      return value;
    }
    const liveDiff = this.liveDiffs.get(record.sessionId);
    if (liveDiff && action !== "changes") {
      await liveDiff;
      guard();
    }
    if (
      this.maintenance.has(record.sessionId) ||
      (action !== "changes" &&
        this.store.get(
          "SELECT task_id FROM dispatch_tasks WHERE target_session_id=? AND status IN ('queued','waiting_approval','running') LIMIT 1",
          record.sessionId,
        ))
    )
      throw new HubError(
        "WORKTREE_BUSY",
        "Wait for or cancel this session's task before reviewing or removing its workspace.",
      );
    if (
      action !== "changes" &&
      ([...this.maintenance.values()].some((root) => overlaps(root, record.sourceRoot)) ||
        [...this.live.values()].some((live) => live.lockWrites && overlaps(live.lockRoot, record.sourceRoot)))
    )
      throw new HubError("PROJECT_BUSY", "Wait for the current shared-project write or merge to finish.");
    this.maintenance.set(record.sessionId, action === "changes" ? record.path : record.sourceRoot);
    let finished!: () => void;
    const completion = new Promise<void>((resolve) => {
      finished = resolve;
    });
    this.maintenanceWaiters.add(completion);
    if (action === "changes") this.liveDiffs.set(record.sessionId, completion);
    try {
      const result =
        action === "changes"
          ? await service.changes(record.id)
          : action === "preview"
            ? await service.preview(record.id)
            : action === "resolve"
              ? await service.resolve(input as ConflictResolution)
              : action === "merge"
                ? await service.apply(input.reviewId!, input.revision!, guard)
                : await service.remove(record.id);
      guard();
      if (action !== "changes")
        this.emit("change", { type: "worktree", instanceId: record.instanceId, sessionId: record.sessionId });
      return result;
    } finally {
      this.maintenance.delete(record.sessionId);
      this.liveDiffs.delete(record.sessionId);
      this.maintenanceWaiters.delete(completion);
      finished();
      this.pump();
    }
  }

  async capabilities(instanceId: string, model?: string, refresh = false, cwd?: string) {
    const instance = this.registry.requireOpen(instanceId);
    const directory = cwd ?? instance.workspace_cwd;
    const key = `${instanceId}:${directory}:${model ?? ""}`;
    const cached = this.capabilityCache.get(key);
    if (!refresh && cached && cached.expires > Date.now()) return cached.value;
    const value = await this.registry.adapters
      .get(instance.agent_type)
      .discoverCapabilities(directory, { model, signal: AbortSignal.timeout(30000) });
    this.registry.requireOpen(instanceId);
    this.capabilityCache.set(key, { expires: Date.now() + 300000, value });
    return value;
  }

  async dispatch(
    identity: HubIdentity,
    input: DispatchInput,
    human = false,
    contextRetry = 0,
  ): Promise<DispatchTask> {
    if (this.stopping) throw new HubError("HUB_SHUTTING_DOWN", "The Hub is shutting down.");
    this.registry.requireAccess(identity, !human);
    const target = this.registry.requireOpen(input.instance_id);
    const chain = identity.callChain ?? (human ? [] : [identity.instanceId]);
    const sameDesktop = !human && input.instance_id === identity.instanceId;
    const topLevelSelfDispatch = sameDesktop && !identity.taskId && !identity.callChain;
    if (topLevelSelfDispatch && input.target.strategy === "active_session") {
      throw new HubError(
        "SELF_TARGET_AMBIGUOUS",
        "Dispatching to your own Desktop requires spawn_tab or an explicit resume_session.",
      );
    }
    if (!topLevelSelfDispatch && (sameDesktop || chain.includes(input.instance_id))) {
      throw new HubError(
        "CALL_CYCLE_DETECTED",
        "The target already appears in the current call chain.",
        "Choose a different open Agent.",
      );
    }
    if (!human && chain.length > (this.options.maxDepth ?? 1))
      throw new HubError("MAX_DEPTH_EXCEEDED", "The dispatch chain has reached the configured depth limit.");
    let session =
      input.target.strategy === "resume_session"
        ? this.store.session(input.target.session_id ?? "")
        : input.target.strategy === "active_session"
          ? this.store.session(target.active_session_id ?? "")
          : undefined;
    if (input.target.strategy === "resume_session" && !session)
      throw new HubError("SESSION_NOT_FOUND", "Choose an existing target session.");
    if (session && session.instanceId !== input.instance_id)
      throw new HubError("SESSION_NOT_FOUND", "The session belongs to another Agent.");
    if (session?.status === "syncing")
      throw new HubError(
        "HISTORY_SYNCING",
        "This native conversation is still being synchronized. Try again when its history is ready.",
      );
    if (session?.status === "running")
      throw new HubError("SESSION_BUSY", "Wait for or stop the current native turn before following up.");
    let binding = session ? this.worktrees?.forSession(session.sessionId) : undefined;
    if (binding?.status === "removed")
      throw new HubError("WORKTREE_REMOVED", "Open a new session after removing its isolated workspace.");
    if (session && this.maintenance.has(session.sessionId))
      throw new HubError("WORKTREE_BUSY", "Wait for this session's review or merge operation.");
    const isolation = input.isolation ?? (binding ? "git_worktree" : "shared");
    if (session && (isolation === "git_worktree") !== !!binding)
      throw new HubError(
        "SESSION_ISOLATION_MISMATCH",
        "Open a new tab to change a session's workspace isolation.",
      );
    if (isolation === "git_worktree" && !this.worktrees)
      throw new HubError("WORKTREE_UNAVAILABLE", "Isolated workspaces are unavailable in this Hub.");
    const cwd = workspace(
      binding?.status === "ready" ? binding.cwd : (input.cwd ?? session?.cwd ?? target.workspace_cwd),
    );
    if (session && !binding && workspace(session.cwd) !== cwd)
      throw new HubError(
        "SESSION_WORKSPACE_MISMATCH",
        "Continue this session in its original project directory.",
      );
    if (binding && input.cwd && ![binding.sourceCwd, binding.cwd].includes(workspace(input.cwd)))
      throw new HubError(
        "SESSION_WORKSPACE_MISMATCH",
        "Continue in this session's source project or isolated workspace.",
      );
    const sourceCwd = binding?.sourceCwd ?? cwd;
    const project =
      isolation === "git_worktree" && !binding ? await this.worktrees!.inspect(sourceCwd) : undefined;
    const modelId = input.model ?? session?.currentModel ?? target.default_model ?? undefined;
    const capabilities = await this.capabilities(input.instance_id, modelId, false, cwd);
    if (!input.edit && !capabilities.permissionModes.includes("read_only"))
      throw new HubError(
        "READ_ONLY_UNSUPPORTED",
        "This Agent cannot enforce read-only tasks.",
        "Choose an Agent with native read-only permissions.",
      );
    if (input.edit && !capabilities.permissionModes.some((mode) => mode === "edit" || mode === "full"))
      throw new HubError("EDIT_UNSUPPORTED", "This Agent does not support file editing.");
    const model = modelId
      ? capabilities.models.find((entry) => entry.id === modelId)
      : (capabilities.models.find((entry) => entry.isDefault) ?? capabilities.models[0]);
    if (modelId && !model)
      throw new HubError(
        "UNSUPPORTED_MODEL",
        `Model ${modelId} is unavailable.`,
        "Use hub_inspect_capabilities to obtain current model IDs.",
      );
    if (
      session &&
      input.model &&
      input.model !== session.currentModel &&
      !capabilities.supportsModelSwitchOnResume
    )
      throw new HubError("MODEL_SWITCH_UNSUPPORTED", "Open a new session to change this Agent's model.");
    if (session && session.editEnabled !== input.edit && !capabilities.supportsPermissionChangeOnResume)
      throw new HubError("PERMISSION_CHANGE_UNSUPPORTED", "Open a new tab to change read/write permissions.");
    let effort = input.effort ?? session?.currentEffort ?? target.default_effort ?? undefined;
    if (input.effort && !model?.efforts.includes(input.effort))
      throw new HubError(
        "UNSUPPORTED_EFFORT",
        `Effort ${input.effort} is unavailable for ${model?.id ?? "the default model"}.`,
        `Available efforts: ${model?.efforts.join(", ") || "provider default only"}.`,
      );
    if (effort && !model?.efforts.includes(effort)) effort = model?.defaultEffort;
    if (input.execution_profile !== "default" && !capabilities.executionProfiles[input.execution_profile])
      throw new HubError("UNSUPPORTED_PROFILE", `This Agent does not support ${input.execution_profile}.`);
    if (["quick", "deep"].includes(input.execution_profile) && !input.effort) {
      const ordered = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].filter((level) =>
        model?.efforts.includes(level),
      );
      effort =
        input.execution_profile === "quick"
          ? (ordered.find((level) => level === "low") ?? ordered[0])
          : ordered.at(-1);
    }
    const slash = input.native_overrides.slash_command;
    if (slash && !capabilities.slashCommands.some((entry) => entry.command === slash))
      throw new HubError(
        "UNSUPPORTED_NATIVE_COMMAND",
        `Native command ${slash} is unavailable.`,
        `Supported commands: ${capabilities.slashCommands.map((entry) => entry.command).join(", ") || "none"}.`,
      );
    if (input.execution_profile === "plan_first" && input.edit)
      throw new HubError("PLAN_IS_READ_ONLY", "The plan_first profile uses read-only permissions.");
    this.registry.requireAccess(identity, !human);
    this.registry.requireOpen(input.instance_id);
    if (session) {
      const latest = this.store.session(session.sessionId);
      if (!latest)
        throw new HubError(
          "SESSION_NOT_FOUND",
          "The native session was removed while its settings were being checked.",
        );
      if (latest.status === "syncing")
        throw new HubError(
          "HISTORY_SYNCING",
          "This native conversation is still being synchronized. Try again when its history is ready.",
        );
      if (latest.status === "running")
        throw new HubError("SESSION_BUSY", "Wait for or stop the current native turn before following up.");
      if (input.cwd && latest.cwd !== session.cwd)
        throw new HubError(
          "SESSION_WORKSPACE_MISMATCH",
          "The native conversation changed its project directory. Submit the task again from its current workspace.",
        );
      const changed =
        (!input.model && latest.currentModel !== session.currentModel) ||
        (!input.effort && latest.currentEffort !== session.currentEffort) ||
        (!input.cwd && latest.cwd !== session.cwd);
      if (changed) {
        if (contextRetry < 2) return this.dispatch(identity, input, human, contextRetry + 1);
        throw new HubError(
          "SESSION_CONTEXT_CHANGED",
          "The native conversation changed while its settings were being checked. Retry after it settles.",
        );
      }
      session = latest;
    }
    if (
      session &&
      this.store.all(
        "SELECT task_id FROM dispatch_tasks WHERE target_session_id=? AND status IN ('queued','waiting_approval','running')",
        session.sessionId,
      ).length
    )
      throw new HubError("SESSION_BUSY", "Wait for or cancel the current turn before following up.");
    if (
      session &&
      (this.maintenance.has(session.sessionId) ||
        this.worktrees?.forSession(session.sessionId)?.status === "removed")
    )
      throw new HubError(
        "WORKTREE_BUSY",
        "This session's workspace changed while the task was being checked. Try again.",
      );

    const taskId = randomUUID();
    const task = this.store.transaction(() => {
      session ??= this.store.createSession(
        input.instance_id,
        input.target.tab_title ?? input.prompt.slice(0, 70),
        cwd,
        human ? "manual" : "hub_dispatch",
        taskId,
        input.edit,
      );
      if (project) binding = this.worktrees!.plan(input.instance_id, session.sessionId, project);
      this.store.run("UPDATE sessions SET is_tab_open=1 WHERE session_id=?", session.sessionId);
      this.store.run(
        `UPDATE agent_instances SET active_session_id=${human ? "?" : "COALESCE(active_session_id,?)"},updated_at=? WHERE instance_id=?`,
        session.sessionId,
        now(),
        input.instance_id,
      );
      const needsApproval =
        (input.edit || (isolation === "git_worktree" && binding?.status !== "ready")) &&
        !this.approvedSessions.has(session.sessionId) &&
        this.options.safetyPolicy !== "yolo_master" &&
        !(this.options.safetyPolicy === "auto_in_workspace" && contained(target.workspace_cwd, sourceCwd));
      const created: DispatchTask = {
        task_id: taskId,
        caller_instance_id: human ? "human" : identity.instanceId,
        target_instance_id: input.instance_id,
        target_session_id: session.sessionId,
        call_chain: [...chain, input.instance_id],
        depth: chain.length,
        prompt: input.prompt,
        cwd,
        source_cwd: sourceCwd,
        isolation,
        worktree_id: binding?.id ?? null,
        requested_model: input.model ?? null,
        resolved_model: model?.id ?? null,
        requested_effort: input.effort ?? null,
        resolved_effort: effort ?? model?.defaultEffort ?? null,
        edit_requested: input.edit,
        approval_status: needsApproval ? "pending" : "not_required",
        execution_profile: input.execution_profile,
        native_overrides: input.native_overrides,
        status: needsApproval ? "waiting_approval" : "queued",
        answer: "",
        error: null,
        touched_files: [],
        created_at: now(),
        started_at: null,
        finished_at: null,
        timeout_seconds: input.timeout_seconds,
      };
      this.store.insertTask(created);
      this.store.audit(identity.instanceId, "dispatch", input.instance_id, {
        taskId,
        model: model?.id,
        effort,
      });
      return created;
    });
    this.prompts.set(taskId, input.prompt);
    const context = this.store.session(task.target_session_id)!;
    this.sessionContexts.set(taskId, { model: context.currentModel, effort: context.currentEffort });
    this.emit("change", {
      type: "task",
      taskId,
      instanceId: input.instance_id,
      sessionId: task.target_session_id,
    });
    this.pump();
    return this.store.task(taskId)!;
  }

  approve(taskId: string, decision: "once" | "session" | "deny") {
    const task = this.store.task(taskId);
    if (!task || task.status !== "waiting_approval")
      throw new HubError("APPROVAL_NOT_PENDING", "This task has no pending approval.");
    this.registry.requireOpen(task.target_instance_id);
    if (decision === "session") this.approvedSessions.add(task.target_session_id);
    this.store.updateTask(
      taskId,
      decision === "deny"
        ? {
            approval_status: "denied",
            status: "cancelled",
            error: "Write access denied by the user.",
            finished_at: now(),
          }
        : { approval_status: "approved", status: "queued" },
    );
    this.store.audit("human", "approve", task.target_instance_id, { taskId, decision });
    if (decision === "deny") {
      this.prompts.delete(taskId);
      this.sessionContexts.delete(taskId);
    }
    this.emit("change", { type: "task", taskId });
    this.pump();
    return this.store.task(taskId)!;
  }

  pump() {
    if (this.pumping || this.stopping) return;
    this.pumping = true;
    try {
      const queued = this.store.all<{ task_id: string }>(
        "SELECT task_id FROM dispatch_tasks WHERE status='queued' ORDER BY created_at,rowid",
      );
      for (const { task_id } of queued) {
        if (this.live.size >= (this.options.maxConcurrent ?? 6)) break;
        const task = this.store.task(task_id)!;
        if (!this.store.instance(task.target_instance_id)?.is_open) continue;
        if (this.maintenance.has(task.target_session_id)) continue;
        const session = this.store.session(task.target_session_id);
        if (session?.status === "syncing" || session?.status === "running") continue;
        const expected = this.sessionContexts.get(task_id);
        let sessionCwd = session?.cwd;
        if (sessionCwd && sessionCwd !== task.cwd) {
          // Native history can spell the same path differently from dispatch.
          try {
            sessionCwd = workspace(sessionCwd);
          } catch {
            /* A missing workspace still fails the comparison. */
          }
        }
        const changed =
          !session ||
          sessionCwd !== task.cwd ||
          (expected &&
            (session.currentModel !== expected.model || session.currentEffort !== expected.effort));
        if (changed) {
          this.approvedSessions.delete(task.target_session_id);
          this.prompts.delete(task_id);
          this.sessionContexts.delete(task_id);
          this.store.updateTask(task_id, {
            status: "failed",
            error:
              "The native conversation changed its workspace or inherited settings while this task was queued. Submit it again to review the current context.",
            finished_at: now(),
          });
          this.emit("change", {
            type: "task",
            taskId: task_id,
            instanceId: task.target_instance_id,
            sessionId: task.target_session_id,
          });
          continue;
        }
        const active = [...this.live.entries()].map(([id, live]) => ({ task: this.store.task(id)!, live }));
        if (
          active.filter((entry) => entry.task.target_instance_id === task.target_instance_id).length >=
          (this.options.maxPerAgent ?? 3)
        )
          continue;
        const binding = task.worktree_id ? this.worktrees?.record(task.worktree_id) : undefined;
        const root = binding && binding.status !== "ready" ? binding.sourceRoot : projectRoot(task.cwd);
        const lockWrites = task.edit_requested || (!!binding && binding.status !== "ready");
        if (
          lockWrites &&
          (active.some((entry) => entry.live.lockWrites && overlaps(root, entry.live.lockRoot)) ||
            [...this.maintenance.values()].some((other) => overlaps(root, other)))
        )
          continue;
        this.launch(task, root, lockWrites);
      }
    } finally {
      this.pumping = false;
    }
  }

  private launch(task: DispatchTask, root: string, lockWrites: boolean) {
    const instance = this.registry.requireOpen(task.target_instance_id);
    const adapter = this.registry.adapters.get(instance.agent_type);
    this.sessionContexts.delete(task.task_id);
    const controller = new AbortController();
    this.store.updateTask(task.task_id, { status: "running", started_at: now() });
    this.store.run("UPDATE sessions SET status='running' WHERE session_id=?", task.target_session_id);
    this.store.addTurn(
      task.target_session_id,
      "user",
      task.prompt,
      task.caller_instance_id === "human" ? "human" : "hub_dispatch",
      task.caller_instance_id,
      task.task_id,
    );
    const turnId = this.store.addTurn(
      task.target_session_id,
      "assistant",
      "",
      task.caller_instance_id === "human" ? "human" : "hub_dispatch",
      task.caller_instance_id,
      task.task_id,
    );
    const live: LiveTask = {
      controller,
      done: Promise.resolve(),
      adapter,
      turnId,
      lockRoot: root,
      lockWrites,
    };
    this.live.set(task.task_id, live);
    live.done = this.execute(task, live);
    this.emit("change", {
      type: "task",
      taskId: task.task_id,
      instanceId: task.target_instance_id,
      sessionId: task.target_session_id,
    });
  }

  private async execute(task: DispatchTask, live: LiveTask) {
    let answer = "";
    const files = new Set<string>();
    const session = this.store.session(task.target_session_id)!;
    const timer = setTimeout(() => {
      void this.cancel(task.task_id, "timed_out", "The task exceeded its time limit.");
    }, task.timeout_seconds * 1000);
    const emit = (event: AdapterTurnEvent) => {
      if (live.controller.signal.aborted) return;
      if (event.type === "text") {
        answer += event.text;
        this.store.updateTurn(live.turnId, answer);
      }
      if (event.type === "tool") this.store.putStep(live.turnId, event.step);
      if (event.type === "session")
        this.store.run(
          "UPDATE sessions SET external_session_id=? WHERE session_id=?",
          event.externalSessionId,
          session.sessionId,
        );
      if (event.type === "native_turn")
        this.store.run(
          "UPDATE turns SET external_turn_id=? WHERE task_id=?",
          event.externalTurnId,
          task.task_id,
        );
      if (event.type === "selection")
        this.store.updateTask(task.task_id, {
          resolved_model: event.model ?? null,
          resolved_effort: event.effort ?? null,
        });
      if (event.type === "files") for (const path of event.paths) files.add(path);
      this.emit("change", {
        type: event.type,
        taskId: task.task_id,
        instanceId: task.target_instance_id,
        sessionId: session.sessionId,
      });
    };
    try {
      if (task.worktree_id) {
        const binding = await this.worktrees!.prepare(task.worktree_id, live.controller.signal);
        this.store.transaction(() => {
          this.store.updateTask(task.task_id, { cwd: binding.cwd });
          this.store.run("UPDATE sessions SET cwd=? WHERE session_id=?", binding.cwd, task.target_session_id);
        });
        task.cwd = binding.cwd;
        session.cwd = binding.cwd;
        live.lockRoot = binding.path;
        live.lockWrites = task.edit_requested;
        live.controller.signal.throwIfAborted();
        this.registry.requireOpen(task.target_instance_id);
        this.pump();
      }
      live.controller.signal.throwIfAborted();
      const target = this.registry.requireOpen(task.target_instance_id);
      // Explicit administrator runs can use task-scoped MCP. Desktop delegation
      // always uses the worker's native engine without access to the desktop bus.
      const connection =
        task.caller_instance_id === "human" && target.hub_role !== "off" ? this.options.hubConfig : undefined;
      const capabilities = connection
        ? await this.capabilities(task.target_instance_id, task.resolved_model ?? undefined, false, task.cwd)
        : undefined;
      live.controller.signal.throwIfAborted();
      const token =
        connection &&
        capabilities?.supportsMcpInjection &&
        this.registry.requireOpen(target.instance_id).hub_role !== "off"
          ? this.registry.issue({
              instanceId: target.instance_id,
              taskId: task.task_id,
              callChain: task.call_chain,
            })
          : undefined;
      const result = await live.adapter.startTurn(
        {
          runId: task.task_id,
          instanceId: task.target_instance_id,
          sessionId: session.sessionId,
          externalSessionId: session.externalSessionId,
          cwd: task.cwd,
          prompt: this.prompts.get(task.task_id) ?? task.prompt,
          model: task.resolved_model ?? undefined,
          effort: task.resolved_effort ?? undefined,
          edit: task.edit_requested,
          profile: task.execution_profile,
          nativeOverrides: task.native_overrides,
          signal: live.controller.signal,
          hub:
            token && connection ? { ...connection, token, instanceId: task.target_instance_id } : undefined,
        },
        emit,
      );
      live.controller.signal.throwIfAborted();
      answer = result.answer;
      for (const path of result.touchedFiles ?? []) files.add(path);
      const latest = this.store.task(task.task_id)!;
      const model = result.model ?? latest.resolved_model;
      const effort = result.effort ?? latest.resolved_effort;
      this.store.transaction(() => {
        this.store.updateTask(task.task_id, {
          status: "succeeded",
          answer,
          resolved_model: model,
          resolved_effort: effort,
          finished_at: now(),
        });
        this.store.run(
          "UPDATE sessions SET external_session_id=?,current_model=?,current_effort=?,edit_enabled=?,summary=?,updated_at=? WHERE session_id=?",
          result.externalSessionId,
          model,
          effort,
          Number(task.edit_requested),
          redactText(answer).slice(0, 200),
          now(),
          session.sessionId,
        );
      });
    } catch (error) {
      this.store.updateTask(task.task_id, {
        status: live.stopStatus ?? "failed",
        answer,
        error: live.stopReason ?? (error instanceof Error ? error.message : String(error)),
        finished_at: now(),
      });
    } finally {
      clearTimeout(timer);
      this.registry.revoke(task.target_instance_id, task.task_id);
      const latest = this.store.task(task.task_id)!;
      if (latest.error && ["failed", "timed_out", "disconnected"].includes(latest.status))
        this.store.putStep(live.turnId, {
          stepId: task.task_id + ":hub-error",
          toolName: "AgentDeck failure",
          kind: "other",
          status: "error",
          error: latest.error,
          outputFull: latest.error,
        });
      this.store.updateTurn(live.turnId, answer, latest.status, [...files]);
      this.store.run(
        "UPDATE turns SET model=?,effort=? WHERE turn_id=?",
        latest.resolved_model,
        latest.resolved_effort,
        live.turnId,
      );
      this.store.run(
        "UPDATE dispatch_tasks SET touched_files_json=? WHERE task_id=?",
        JSON.stringify([...files].map(redactText)),
        task.task_id,
      );
      this.store.run(
        "UPDATE sessions SET status=?,updated_at=? WHERE session_id=?",
        latest.status === "failed" ? "error" : "idle",
        now(),
        session.sessionId,
      );
      this.store.run(
        "UPDATE agent_instances SET updated_at=? WHERE instance_id=?",
        now(),
        task.target_instance_id,
      );
      this.live.delete(task.task_id);
      this.prompts.delete(task.task_id);
      this.emit("change", {
        type: "task",
        taskId: task.task_id,
        instanceId: task.target_instance_id,
        sessionId: session.sessionId,
      });
      queueMicrotask(() => this.pump());
    }
  }

  async cancel(taskId: string, status: TaskStatus = "cancelled", reason = "Cancelled by the user.") {
    const task = this.store.task(taskId);
    if (!task) throw new HubError("TASK_NOT_FOUND", "This task does not exist.");
    if (terminalStatuses.has(task.status)) return task;
    const live = this.live.get(taskId);
    if (!live) {
      this.store.updateTask(taskId, { status, error: reason, finished_at: now() });
      this.prompts.delete(taskId);
      this.sessionContexts.delete(taskId);
      this.emit("change", { type: "task", taskId });
      return this.store.task(taskId)!;
    }
    live.stopStatus = status;
    live.stopReason = reason;
    live.controller.abort(new Error(reason));
    const forceTimer = setTimeout(() => {
      void live.adapter.cancelTurn(taskId, true).catch(() => {});
    }, 2000);
    try {
      await live.adapter.cancelTurn(taskId);
      await live.done;
    } finally {
      clearTimeout(forceTimer);
    }
    return this.store.task(taskId)!;
  }

  async wait(taskIds: string[], waitFor: "all" | "any", seconds: number, signal?: AbortSignal) {
    const deadline = Date.now() + seconds * 1000;
    while (true) {
      const tasks = taskIds.map((id) => this.store.task(id)!);
      const statuses = tasks.map((task) => terminalStatuses.has(task.status));
      if ((waitFor === "all" ? statuses.every(Boolean) : statuses.some(Boolean)) || Date.now() >= deadline)
        return tasks;
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          cleanup();
          resolve();
        };
        const abort = () => {
          cleanup();
          reject(signal?.reason);
        };
        const cleanup = () => {
          clearTimeout(timer);
          this.off("change", done);
          signal?.removeEventListener("abort", abort);
        };
        const timer = setTimeout(done, Math.min(1000, deadline - Date.now()));
        this.once("change", done);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }

  async closeInstance(instanceId: string) {
    const adapter = this.registry.adapters.get(this.registry.requireOpen(instanceId).agent_type);
    this.registry.close(instanceId);
    await Promise.allSettled(
      this.store.pendingTaskIds({ instanceId }).map((id) => this.cancel(id, "cancelled", "agent_closed")),
    );
    await adapter.closeInstance?.(instanceId);
    this.emit("change", { type: "registry", instanceId });
  }

  async dispose() {
    this.stopping = true;
    await Promise.allSettled(
      this.store.pendingTaskIds().map((id) => this.cancel(id, "disconnected", "The Hub is shutting down.")),
    );
    await Promise.allSettled([...this.maintenanceWaiters]);
    await this.registry.adapters.dispose();
  }
}

export function contained(root: string, cwd: string) {
  const path = relative(root, cwd);
  return path === "" || (!path.startsWith(".." + sep) && path !== ".." && !isAbsolute(path));
}
function overlaps(first: string, second: string) {
  return contained(first, second) || contained(second, first);
}
function projectRoot(cwd: string) {
  let current = cwd;
  while (dirname(current) !== current) {
    if (existsSync(current + sep + ".git")) return current;
    current = dirname(current);
  }
  return cwd;
}
