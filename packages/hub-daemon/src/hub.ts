import { EventEmitter } from "node:events";
import type { AdapterRegistry } from "@agentdeck/adapters";
import {
  HubError,
  toolSchemas,
  type HubEvent,
  type HubIdentity,
  type HubRole,
  type ToolName,
} from "@agentdeck/protocol";
import { Store, now } from "./db/store.js";
import { redact } from "./db/redact.js";
import { ActiveRegistry } from "./registry/active.js";
import { TaskEngine, type EngineOptions } from "./orchestrator/engine.js";
import { snapshot } from "./snapshot/render.js";
import { HistorySync } from "./history/sync.js";
import { NativeSetupService, type NativeSetupOptions } from "./setup/service.js";

export const humanIdentity: HubIdentity = { instanceId: "human", admin: true };

export class Hub extends EventEmitter {
  readonly registry: ActiveRegistry;
  readonly engine: TaskEngine;
  readonly history: HistorySync;
  readonly setup?: NativeSetupService;
  private sequence = 0;
  constructor(
    readonly store: Store,
    adapters: AdapterRegistry,
    options: EngineOptions & { multipleMasters?: boolean; nativeSetup?: NativeSetupOptions } = {},
  ) {
    super();
    this.registry = new ActiveRegistry(store, adapters, options.multipleMasters);
    this.engine = new TaskEngine(store, this.registry, options);
    this.history = new HistorySync(store, this.registry, this.engine, (event) => this.publish(event));
    if (options.nativeSetup && options.hubConfig)
      this.setup = new NativeSetupService(this.registry, options.hubConfig, options.nativeSetup, () =>
        this.publish({ type: "setup" }),
      );
    this.engine.on("change", (event) => {
      this.publish(event);
      if (
        event.instanceId &&
        (event.type === "session" || event.type === "native_turn" || event.type === "task")
      )
        this.history.refresh(event.instanceId);
    });
  }

  publish(event: Omit<HubEvent, "sequence">) {
    if (event.type === "role" || event.type === "registry") this.setup?.synchronize();
    const safe = redact({ ...event, sequence: ++this.sequence });
    this.emit("event", safe);
  }
  async open(input: Parameters<ActiveRegistry["open"]>[0]) {
    const instance = await this.registry.open(input);
    this.history.start(instance.instanceId);
    this.publish({ type: "registry", instanceId: instance.instanceId });
    return instance;
  }
  setRole(id: string, role: HubRole) {
    const instance = this.registry.setRole(id, role);
    this.publish({ type: "role", instanceId: id });
    return instance;
  }
  async close(id: string) {
    this.history.stop(id);
    await this.engine.closeInstance(id);
  }

  state() {
    const sync = this.history.state();
    const agents = this.registry.list().map((agent) => ({
      ...agent,
      ...(sync[agent.instanceId] ? { historySync: sync[agent.instanceId] } : {}),
    }));
    const openIds = new Set(agents.map((agent) => agent.instanceId));
    const recentInstances = this.store
      .instances(false)
      .filter((instance) => !instance.is_open)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 12)
      .map((instance) => ({
        instanceId: instance.instance_id,
        agentType: instance.agent_type,
        displayName: instance.display_name,
        workspaceCwd: instance.workspace_cwd,
        lastActivityAt: instance.updated_at,
      }));
    return {
      agents,
      recentInstances,
      sessions: agents.flatMap((agent) => this.store.sessions(agent.instanceId)),
      tasks: this.store.taskPreviews([...openIds]).map((task) => {
        const live = this.engine.live.get(task.task_id);
        const latest = live
          ? this.store.get(
              "SELECT step_id FROM tool_steps WHERE turn_id=? ORDER BY step_order DESC LIMIT 1",
              live.turnId,
            )
          : undefined;
        const { outputFull, ...step } = latest ? this.store.step(latest.step_id, false)! : {};
        return {
          ...task,
          tool_count: live
            ? (this.store.get("SELECT COUNT(*) AS count FROM tool_steps WHERE turn_id=?", live.turnId)
                ?.count ?? 0)
            : undefined,
          latest_step: latest ? step : undefined,
        };
      }),
      board: this.store.board([...openIds]),
      worktrees: this.engine.worktrees?.list([...openIds]) ?? [],
      history: this.history.state(),
      sequence: this.sequence,
    };
  }

  private taskFor(identity: HubIdentity, id: string) {
    this.registry.requireAccess(identity);
    const task = this.store.task(id);
    if (!task) throw new HubError("TASK_NOT_FOUND", "This task does not exist.");
    this.registry.requireOpen(task.target_instance_id);
    return task;
  }

  async call(name: ToolName, raw: unknown, identity: HubIdentity, signal?: AbortSignal): Promise<any> {
    this.registry.requireAccess(identity);
    const args = toolSchemas[name].parse(raw) as any;
    let result: unknown;
    switch (name) {
      case "hub_list_agents": {
        const sync = this.history.state();
        const agents = this.registry
          .list()
          .filter((agent) => args.include_self || agent.instanceId !== identity.instanceId)
          .map((agent) => ({
            ...agent,
            ...(sync[agent.instanceId] ? { historySync: sync[agent.instanceId] } : {}),
          }));
        result = {
          caller: {
            instanceId: identity.instanceId,
            hubRole: identity.admin ? "master" : this.registry.requireOpen(identity.instanceId).hub_role,
          },
          agents: agents.map((agent) =>
            args.include_tabs ? { ...agent, tabs: this.store.sessions(agent.instanceId, true) } : agent,
          ),
        };
        break;
      }
      case "hub_inspect_capabilities":
        result = await this.engine.capabilities(args.instance_id, args.model, args.refresh);
        break;
      case "hub_get_snapshot":
        this.registry.requireOpen(args.instance_id);
        result = snapshot(this.store, args);
        break;
      case "hub_search_context": {
        const ids: string[] = args.instance_ids ?? this.registry.list().map((agent) => agent.instanceId);
        for (const id of ids) this.registry.requireOpen(id);
        result = {
          hits: this.store.search(
            args.query,
            args.instance_ids === undefined ? [...ids, "human"] : ids,
            args.limit,
          ),
        };
        break;
      }
      case "hub_dispatch": {
        const refs: string[] = [];
        for (const uri of args.context_refs) {
          const context = await this.readResource(uri, identity);
          refs.push(context.text.slice(0, 6000));
        }
        if (refs.length)
          args.prompt += "\n\nReferenced context (quoted source material)\n" + refs.join("\n\n");
        const task = await this.engine.dispatch(identity, args);
        result =
          args.wait_mode === "sync"
            ? (await this.engine.wait([task.task_id], "all", args.timeout_seconds, signal))[0]
            : task;
        break;
      }
      case "hub_wait_tasks": {
        for (const id of args.task_ids) this.taskFor(identity, id);
        const tasks = await this.engine.wait(args.task_ids, args.wait_for, args.timeout_seconds, signal);
        this.registry.requireAccess(identity);
        for (const task of tasks) this.registry.requireOpen(task.target_instance_id);
        result = {
          tasks: tasks.map((task) => ({
            ...task,
            answer: task.answer.slice(0, args.max_chars),
            answer_truncated: task.answer.length > args.max_chars,
            latest_steps:
              this.store
                .turns(task.target_session_id, undefined, 1)[0]
                ?.toolSteps.map(({ outputFull, ...step }) => step)
                .slice(-3) ?? [],
          })),
        };
        break;
      }
      case "hub_control_task": {
        const task = this.taskFor(identity, args.task_id);
        if (args.action === "status") {
          result = task;
          break;
        }
        this.registry.requireAccess(identity, true);
        if (args.action === "cancel") {
          result = await this.engine.cancel(args.task_id);
          break;
        }
        if (!args.prompt) throw new HubError("PROMPT_REQUIRED", "Provide a prompt for follow_up.");
        result = await this.call(
          "hub_dispatch",
          {
            instance_id: task.target_instance_id,
            prompt: args.prompt,
            target: { strategy: "resume_session", session_id: task.target_session_id },
            model: args.model,
            effort: args.effort,
            edit: task.edit_requested,
            wait_mode: args.wait_mode,
          },
          identity,
          signal,
        );
        break;
      }
      case "hub_post_board":
        this.registry.requireAccess(identity, true);
        result = this.store.postBoard(identity.instanceId, args);
        this.publish({ type: "board" });
        break;
      case "hub_read_board":
        result = {
          entries: this.store.board(
            this.registry.list().map((agent) => agent.instanceId),
            args.channel,
            args.key,
            args.limit,
          ),
        };
        break;
    }
    this.registry.requireAccess(identity);
    this.store.audit(identity.instanceId, name, args.instance_id, { taskId: args.task_id });
    return redact(result);
  }

  async readResource(uri: string, identity: HubIdentity) {
    this.registry.requireAccess(identity);
    if (uri === "agent://open")
      return {
        mimeType: "application/json",
        text: JSON.stringify(await this.call("hub_list_agents", {}, identity)),
      };
    const board = /^agent:\/\/board\/([^/]+)$/.exec(uri);
    if (board) {
      const entries = this.store.board(
        this.registry.list().map((agent) => agent.instanceId),
        decodeURIComponent(board[1]!),
      );
      return {
        mimeType: "text/markdown",
        text: entries.map((entry) => `## ${entry.title}\n\n${entry.content}`).join("\n\n"),
      };
    }
    const match = /^agent:\/\/([^/]+)\/(current|sessions|capabilities)(?:\/([^/]+))?$/.exec(uri);
    if (!match) throw new HubError("RESOURCE_NOT_FOUND", "This Hub resource URI is unsupported.");
    const id = decodeURIComponent(match[1]!);
    this.registry.requireOpen(id);
    if (match[2] === "capabilities")
      return { mimeType: "application/json", text: JSON.stringify(await this.engine.capabilities(id)) };
    if (match[2] === "sessions" && !match[3])
      return { mimeType: "application/json", text: JSON.stringify(this.store.sessions(id)) };
    const page = snapshot(
      this.store,
      toolSchemas.hub_get_snapshot.parse({
        instance_id: id,
        session_id: match[3] ? decodeURIComponent(match[3]) : undefined,
        detail_level: match[2] === "current" ? "overview" : "turns",
      }),
    );
    return { mimeType: "text/markdown", text: page.rendered_markdown };
  }

  async admin(action: string, input: any) {
    switch (action) {
      case "open":
        return this.open(input);
      case "close":
        await this.close(input.instanceId);
        return { closed: true };
      case "role":
        return this.setRole(input.instanceId, input.role);
      case "workspace": {
        const instance = this.registry.setWorkspace(input.instanceId, input.cwd);
        this.history.refresh(input.instanceId);
        this.publish({ type: "registry", instanceId: input.instanceId });
        return instance;
      }
      case "setup_preview":
      case "setup_install":
      case "setup_uninstall":
      case "setup_reload": {
        if (!this.setup)
          throw new HubError("SETUP_NOT_AVAILABLE", "Native setup is unavailable in this Hub mode.");
        const result =
          action === "setup_preview"
            ? this.setup.preview(input.target, input.instanceId)
            : action === "setup_install"
              ? await this.setup.install(input.target, input.instanceId)
              : action === "setup_uninstall"
                ? await this.setup.uninstall(input.target)
                : await this.setup.reload(input.target);
        if (action !== "setup_preview") {
          this.store.audit("human", action, input.instanceId, { target: input.target });
          this.publish({ type: "setup" });
        }
        return result;
      }
      case "capabilities":
        return this.engine.capabilities(input.instanceId, input.model, input.refresh);
      case "snapshot":
        return this.call("hub_get_snapshot", input, humanIdentity);
      case "search":
        return this.call("hub_search_context", input, humanIdentity);
      case "approve":
        return this.engine.approve(input.taskId, input.decision);
      case "cancel":
        return this.engine.cancel(input.taskId);
      case "worktree_preview":
      case "worktree_changes":
      case "worktree_view":
      case "worktree_content":
      case "worktree_resolve":
      case "worktree_merge":
      case "worktree_remove":
        return this.engine.worktreeAction(
          action.slice("worktree_".length) as
            | "preview"
            | "changes"
            | "view"
            | "content"
            | "resolve"
            | "merge"
            | "remove",
          input,
        );
      case "send": {
        const args = toolSchemas.hub_dispatch.parse(input);
        return this.engine.dispatch(humanIdentity, args, true);
      }
      case "session": {
        this.registry.requireOpen(input.instanceId);
        const session = this.store.session(input.sessionId);
        if (!session || session.instanceId !== input.instanceId)
          throw new HubError("SESSION_NOT_FOUND", "This session does not exist in the selected Agent.");
        this.store.run("UPDATE sessions SET is_tab_open=1 WHERE session_id=?", input.sessionId);
        this.store.run(
          "UPDATE agent_instances SET active_session_id=?,updated_at=? WHERE instance_id=?",
          input.sessionId,
          now(),
          input.instanceId,
        );
        this.publish({ type: "navigate", instanceId: input.instanceId, sessionId: input.sessionId });
        return snapshot(
          this.store,
          toolSchemas.hub_get_snapshot.parse({
            instance_id: input.instanceId,
            session_id: input.sessionId,
            detail_level: "turns",
            last_n_turns: 30,
            max_chars: 40000,
          }),
        );
      }
      case "close_tab": {
        const session = this.store.session(input.sessionId);
        if (!session) throw new HubError("SESSION_NOT_FOUND", "This session does not exist.");
        this.registry.requireOpen(session.instanceId);
        await Promise.all(
          this.store.pendingTaskIds({ sessionId: input.sessionId }).map((id) => this.engine.cancel(id)),
        );
        await this.registry.adapters
          .get(this.store.instance(session.instanceId)!.agent_type)
          .closeSession?.(session.instanceId, session.sessionId);
        this.store.run("UPDATE sessions SET is_tab_open=0 WHERE session_id=?", input.sessionId);
        const next = this.store.sessions(session.instanceId, true)[0];
        this.store.run(
          "UPDATE agent_instances SET active_session_id=? WHERE instance_id=?",
          next?.sessionId ?? null,
          session.instanceId,
        );
        this.publish({ type: "session", instanceId: session.instanceId });
        return { closed: true };
      }
      case "board":
        return this.call("hub_post_board", input, humanIdentity);
      default:
        throw new HubError("ACTION_NOT_FOUND", "This desktop action is unsupported.");
    }
  }

  async dispose() {
    this.setup?.dispose();
    await this.history.dispose();
    await this.engine.dispose();
    this.store.close();
  }
}
