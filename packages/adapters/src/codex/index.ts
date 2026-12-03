import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { HubError, type AgentCapabilities, type NormalizedToolStep } from "@agentdeck/protocol";
import { JsonRpcProcess } from "../json-rpc.js";
import { findExecutable } from "../process.js";
import type {
  AgentAdapter,
  AdapterTurnEvent,
  AdapterTurnRequest,
  HistoryEvent,
  NativeHistoryCache,
} from "../types.js";
import { CodexHistory } from "./history.js";
import { hubMcpToolPolicy } from "./mcp-policy.js";
import { createHash } from "node:crypto";
import { WarmPool, type WarmWorker } from "../warm-pool.js";

interface CodexWorker extends WarmWorker {
  rpc: JsonRpcProcess;
  initialized: boolean;
  threadId?: string;
}

function codexConfig(): Record<string, any> {
  try {
    return parse(
      readFileSync(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml"), "utf8"),
    );
  } catch {
    return {};
  }
}
function findConfiguredCli(config: any): string | undefined {
  for (const server of Object.values(config.mcp_servers ?? {}) as any[])
    if (typeof server?.env?.CODEX_CLI_PATH === "string") return server.env.CODEX_CLI_PATH;
}

export class CodexAdapter implements AgentAdapter {
  readonly agentType = "codex";
  private readonly history = new CodexHistory();
  private readonly active = new Map<string, { rpc: JsonRpcProcess; threadId?: string; turnId?: string }>();
  constructor(private readonly pool = new WarmPool()) {}
  private command() {
    const path = findExecutable("codex", process.platform === "win32" ? ["codex.exe"] : ["codex"], [
      process.env.CODEX_CLI_PATH,
      findConfiguredCli(codexConfig()),
    ]);
    if (!path) throw new HubError("CLI_NOT_FOUND", "Install Codex CLI or set AGENTDECK_CODEX_PATH.");
    return path;
  }
  async detectInstallation() {
    try {
      return { installed: true, executablePath: this.command() };
    } catch (error) {
      return { installed: false, issues: [(error as Error).message] };
    }
  }

  private async initialize(rpc: JsonRpcProcess, signal: AbortSignal) {
    await rpc.request(
      "initialize",
      { clientInfo: { name: "agentdeck", title: "AgentDeck", version: "0.1.0" }, capabilities: {} },
      signal,
    );
    rpc.notify("initialized", {});
  }

  async discoverCapabilities(
    cwd: string,
    opts: { model?: string; signal?: AbortSignal } = {},
  ): Promise<AgentCapabilities> {
    const signal = opts.signal ?? AbortSignal.timeout(30000);
    const rpc = new JsonRpcProcess(this.command(), ["app-server", "--stdio"], cwd, process.env);
    try {
      await this.initialize(rpc, signal);
      const models: AgentCapabilities["models"] = [];
      let cursor: string | null = null;
      do {
        const page = await rpc.request("model/list", { limit: 50, includeHidden: false, cursor }, signal);
        for (const model of page.data ?? [])
          models.push({
            id: model.model ?? model.id,
            displayName: model.displayName,
            isDefault: model.isDefault,
            efforts: model.supportedReasoningEfforts.map((effort: any) => effort.reasoningEffort),
            defaultEffort: model.defaultReasoningEffort,
          });
        cursor = page.nextCursor;
      } while (cursor);
      return {
        agentType: this.agentType,
        supportsMultiSession: true,
        supportsStreaming: true,
        supportsCancel: true,
        supportsModelSwitchOnResume: true,
        supportsPermissionChangeOnResume: true,
        supportsMcpInjection: true,
        models,
        permissionModes: ["read_only", "edit", "plan"],
        executionProfiles: {
          default: { description: "Codex defaults", nativeMapping: "app-server thread and turn" },
          quick: { description: "Low effort", nativeMapping: "turn/start effort" },
          deep: { description: "High effort", nativeMapping: "turn/start effort" },
          plan_first: { description: "Read-only planning", nativeMapping: "readOnly sandbox" },
          autonomous_goal: {
            description: "Long-running goal with acceptance checks",
            nativeMapping: "persistent thread and goal instructions",
          },
        },
        slashCommands: [],
      };
    } finally {
      await rpc.close();
    }
  }

  async startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void) {
    const command = this.command(),
      config = codexConfig();
    const signature = createHash("sha256")
      .update(JSON.stringify([command, req.cwd, req.edit, req.hub ?? null, config]))
      .digest("hex");
    const create = (): CodexWorker => {
      const rpc = new JsonRpcProcess(command, ["app-server", "--stdio"], req.cwd, process.env);
      rpc.on("request", (request) => {
        try {
          if (request.method.endsWith("/requestApproval")) rpc.respond(request.id, { decision: "decline" });
          else
            rpc.respond(request.id, undefined, {
              code: -32601,
              message: "This request needs interactive handling in Codex.",
            });
        } catch {
          void rpc.force();
        }
      });
      return {
        rpc,
        initialized: false,
        get pid() {
          return rpc.pid;
        },
        isAlive: () => rpc.isAlive(),
        close: () => rpc.close(),
      };
    };
    let lease = await this.pool.acquire(
      req.instanceId,
      req.sessionId,
      this.agentType,
      signature,
      create,
      req.signal,
    );
    if (lease.value.threadId && lease.value.threadId !== req.externalSessionId) {
      await lease.release(false);
      lease = await this.pool.acquire(
        req.instanceId,
        req.sessionId,
        this.agentType,
        signature,
        create,
        req.signal,
      );
    }
    const worker = lease.value,
      rpc = worker.rpc;
    const active = {
      rpc,
      threadId: req.externalSessionId ?? undefined,
      turnId: undefined as string | undefined,
    };
    this.active.set(req.runId, active);
    const completion = Promise.withResolvers<any>();
    void completion.promise.catch(() => {});
    const files = new Set<string>();
    let answer = "",
      recording = false,
      succeeded = false;
    const failure = (error: Error) => completion.reject(error);
    const notification = (message: any) => {
      if (!recording) return;
      const params = message.params ?? {};
      if (params.threadId && active.threadId && params.threadId !== active.threadId) return;
      if (message.method === "turn/started") {
        active.turnId = params.turn.id;
        emit({ type: "native_turn", externalTurnId: params.turn.id });
      }
      if (message.method === "item/agentMessage/delta") {
        answer += params.delta;
        emit({ type: "text", text: params.delta });
      }
      if (["item/started", "item/completed"].includes(message.method)) {
        const item = params.item;
        if (item.type === "agentMessage" && message.method === "item/completed" && item.text && !answer) {
          answer = item.text;
          emit({ type: "text", text: item.text });
        }
        if (["commandExecution", "fileChange", "mcpToolCall", "webSearch"].includes(item.type)) {
          const stepId = `${req.runId}:${item.id}`;
          const step: NormalizedToolStep = {
            stepId,
            toolName: item.type === "mcpToolCall" ? `${item.server}/${item.tool}` : item.type,
            kind:
              item.type === "fileChange"
                ? "edit"
                : item.type === "commandExecution"
                  ? "command"
                  : item.type === "mcpToolCall"
                    ? "mcp"
                    : "search",
            target: item.command ?? item.changes?.[0]?.path ?? item.query,
            status:
              message.method === "item/started"
                ? "running"
                : ["failed", "declined"].includes(item.status)
                  ? "error"
                  : "ok",
            outputFull: item.aggregatedOutput ?? (item.result ? JSON.stringify(item.result) : undefined),
          };
          emit({ type: "tool", step });
          for (const change of item.changes ?? []) files.add(change.path);
        }
      }
      if (message.method === "turn/completed") completion.resolve(params.turn);
    };
    rpc.on("failure", failure);
    rpc.on("notification", notification);
    const abort = () => {
      completion.reject(req.signal.reason);
      void this.cancelTurn(req.runId).catch(() => {});
    };
    req.signal.addEventListener("abort", abort, { once: true });
    try {
      req.signal.throwIfAborted();
      if (!worker.initialized) {
        await this.initialize(rpc, req.signal);
        worker.initialized = true;
      }
      const mcpServers: Record<string, any> = Object.fromEntries(
        Object.keys(config.mcp_servers ?? {}).map((name) => [name, { enabled: false }]),
      );
      if (req.hub)
        mcpServers.agent_hub = {
          command: req.hub.nodePath,
          args: [req.hub.shimPath],
          enabled: true,
          tools: hubMcpToolPolicy,
          env: {
            AGENTDECK_RUNTIME_FILE: req.hub.runtimeFile,
            AGENTDECK_INSTANCE_ID: req.hub.instanceId,
            AGENTDECK_TOKEN: req.hub.token,
            ELECTRON_RUN_AS_NODE: "1",
          },
        };
      const thread = await rpc.request(
        req.externalSessionId ? "thread/resume" : "thread/start",
        {
          ...(req.externalSessionId ? { threadId: req.externalSessionId, excludeTurns: true } : {}),
          cwd: req.cwd,
          model: req.model,
          approvalPolicy: "never",
          sandbox: req.edit ? "workspace-write" : "read-only",
          serviceName: "agentdeck",
          config: { mcp_servers: mcpServers, features: { multi_agent: false } },
        },
        req.signal,
      );
      active.threadId = thread.thread.id;
      if (req.externalSessionId && active.threadId !== req.externalSessionId)
        throw new Error("Codex resumed a different thread.");
      worker.threadId = active.threadId;
      emit({ type: "session", externalSessionId: active.threadId! });
      emit({ type: "selection", model: thread.model ?? req.model, effort: req.effort });
      const prompt =
        req.profile === "autonomous_goal"
          ? "Complete the following goal. Verify the stated acceptance criteria and continue working until they are satisfied.\n\n" +
            req.prompt
          : req.profile === "plan_first"
            ? "Use read-only tools to plan the following work.\n\n" + req.prompt
            : req.prompt;
      recording = true;
      const turn = await rpc.request(
        "turn/start",
        {
          threadId: active.threadId,
          model: req.model,
          effort: req.effort,
          cwd: req.cwd,
          approvalPolicy: "never",
          input: [{ type: "text", text: prompt, text_elements: [] }],
          sandboxPolicy: req.edit
            ? {
                type: "workspaceWrite",
                writableRoots: [req.cwd],
                networkAccess: false,
                excludeTmpdirEnvVar: true,
                excludeSlashTmp: true,
              }
            : { type: "readOnly", networkAccess: false },
        },
        req.signal,
      );
      active.turnId = turn.turn.id;
      emit({ type: "native_turn", externalTurnId: turn.turn.id });
      const finished = await completion.promise;
      req.signal.throwIfAborted();
      if (finished.status !== "completed")
        throw new Error(finished.error?.message ?? `Codex ended with ${finished.status}.`);
      if (!answer.trim()) throw new Error("Codex returned an empty answer.");
      succeeded = true;
      return {
        externalSessionId: active.threadId!,
        answer: answer.trim(),
        model: req.model,
        effort: req.effort,
        touchedFiles: [...files],
      };
    } finally {
      recording = false;
      req.signal.removeEventListener("abort", abort);
      rpc.off("failure", failure);
      rpc.off("notification", notification);
      try {
        await lease.release(succeeded && !req.signal.aborted && !req.hub);
      } finally {
        this.active.delete(req.runId);
      }
    }
  }

  async cancelTurn(id: string, force = false) {
    const active = this.active.get(id);
    if (!active) return;
    if (force) await active.rpc.force();
    else if (active.threadId && active.turnId)
      await active.rpc
        .request(
          "turn/interrupt",
          { threadId: active.threadId, turnId: active.turnId },
          AbortSignal.timeout(1800),
        )
        .catch(() => {});
  }
  listSessions(instanceId: string) {
    return this.history.listSessions(instanceId);
  }
  readSessionMeta(instanceId: string, sessionId: string) {
    return this.history.session(instanceId, sessionId);
  }
  readSessionTurns(instanceId: string, sessionId: string) {
    return this.history.readSessionTurns(instanceId, sessionId);
  }
  configureHistoryCache(cache: NativeHistoryCache) {
    this.history.configureHistoryCache(cache);
  }
  readNativeHistory(instanceId: string, sessionId: string) {
    return this.history.readNativeHistory(instanceId, sessionId);
  }
  historyMetrics() {
    return this.history.metrics();
  }
  workerMetrics() {
    return this.pool.metrics(this.agentType);
  }
  async closeInstance(instanceId: string) {
    await this.pool.closeScope(instanceId);
  }
  async closeSession(instanceId: string, sessionId: string) {
    await this.pool.closeSession(instanceId, sessionId, this.agentType);
  }
  watchExternalChanges(instanceId: string, onEvent: (event: HistoryEvent) => void) {
    return this.history.watch(instanceId, onEvent);
  }
  async dispose() {
    await this.pool.dispose();
    await this.history.dispose();
  }
}
