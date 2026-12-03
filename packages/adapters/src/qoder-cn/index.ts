import type { Query } from "@qodercn-ai/qodercn-agent-sdk";
import { homedir } from "node:os";
import { join } from "node:path";
import { HubError, type AgentCapabilities } from "@agentdeck/protocol";
import { findExecutable, spawnManaged } from "../process.js";
import { ClaudeHistory, claudeProjectDirectory } from "../claude-code/history.js";
import { lstat } from "node:fs/promises";
import { JsonlTail } from "../history/jsonl.js";
import { sdkEventRecorder } from "../sdk-events.js";
import type { AgentAdapter, AdapterTurnEvent, AdapterTurnRequest } from "../types.js";

export class QoderCnAdapter implements AgentAdapter {
  readonly agentType = "qoder-cn";
  private readonly history = new ClaudeHistory(join(homedir(), ".qoder-cn"), this.agentType);
  listSessions = this.history.listSessions.bind(this.history);
  readSessionTurns = this.history.readSessionTurns.bind(this.history);
  readNativeHistory = this.history.readNativeHistory.bind(this.history);
  watchExternalChanges = this.history.watch.bind(this.history);
  updateHistoryScope = this.history.updateScope.bind(this.history);
  private readonly active = new Map<string, { execution: Query; abortController: AbortController }>();
  private command() {
    const command = findExecutable(
      this.agentType,
      process.platform === "win32" ? ["qoderclicn.exe"] : ["qoderclicn"],
      [process.env.QODERCN_CLI_PATH],
    );
    if (!command)
      throw new HubError("CLI_NOT_FOUND", "Install Qoder CN CLI and log in, or set AGENTDECK_QODER_CN_PATH.");
    return command;
  }
  async detectInstallation() {
    try {
      return { installed: true, executablePath: this.command() };
    } catch (error) {
      return { installed: false, issues: [(error as Error).message] };
    }
  }

  async discoverCapabilities(
    cwd: string,
    opts: { model?: string; signal?: AbortSignal } = {},
  ): Promise<AgentCapabilities> {
    const { qodercliAuth, resolveSettings, startDaemon } = await import("@qodercn-ai/qodercn-agent-sdk");
    const signal = opts.signal ?? AbortSignal.timeout(30000);
    signal.throwIfAborted();
    const daemon = await startDaemon({
      auth: qodercliAuth(),
      pathToQoderCLIExecutable: this.command(),
      initializeTimeoutMs: 10000,
    });
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= daemon.stop());
    const abort = () => {
      void stop().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      if (!(await daemon.auth())) throw new HubError("AUTH_REQUIRED", "Sign in to the Qoder CN CLI.");
      const available = (await daemon.getModels()).filter((model) => model.isEnabled !== false);
      const name = (await resolveSettings({ cwd })).effective.model;
      const defaultModel =
        available.find((model) => [model.displayName, model.value, model.modelId].includes(name ?? "")) ??
        available.find((model) => model.isDefault);
      signal.throwIfAborted();
      const models = available.map((model) => ({
        id: model.displayName,
        displayName: model.displayName,
        isDefault: model === defaultModel,
        efforts: model.efforts ?? [],
      }));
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
          default: { description: "Qoder defaults", nativeMapping: "configured CN model" },
          quick: { description: "Lowest effort", nativeMapping: "reasoning-effort" },
          deep: { description: "Highest effort", nativeMapping: "reasoning-effort" },
          plan_first: { description: "Read-only planning", nativeMapping: "read-only tools" },
        },
        slashCommands: [],
      };
    } finally {
      signal.removeEventListener("abort", abort);
      await stop();
    }
  }

  async startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void) {
    const { qodercliAuth, query } = await import("@qodercn-ai/qodercn-agent-sdk");
    const abortController = new AbortController();
    const tools = req.edit ? ["Read", "Grep", "Glob", "Edit", "Write"] : ["Read", "Grep", "Glob"];
    const recorder = sdkEventRecorder(req.runId, emit);
    const hub = req.hub;
    const startedAt = Date.now();
    const prompt =
      req.profile === "plan_first"
        ? "Plan the requested work using read-only tools.\n\n" + req.prompt
        : req.prompt;
    const execution = query({
      prompt,
      options: {
        auth: qodercliAuth(),
        pathToQoderCLIExecutable: this.command(),
        abortController,
        cwd: req.cwd,
        model: req.model,
        resume: req.externalSessionId ?? undefined,
        strictMcpConfig: true,
        tools,
        includePartialMessages: true,
        allowedTools: [...tools, ...(hub ? ["mcp__agent_hub__*"] : [])],
        permissionMode: req.edit ? "acceptEdits" : "default",
        mcpServers: hub
          ? {
              agent_hub: {
                command: hub.nodePath,
                args: [hub.shimPath],
                env: {
                  AGENTDECK_RUNTIME_FILE: hub.runtimeFile,
                  AGENTDECK_INSTANCE_ID: hub.instanceId,
                  AGENTDECK_TOKEN: hub.token,
                  ELECTRON_RUN_AS_NODE: "1",
                },
              },
            }
          : {},
        canUseTool: async (name, toolInput) =>
          hub && name.startsWith("mcp__agent_hub__")
            ? { behavior: "allow", updatedInput: toolInput }
            : { behavior: "deny", message: "This operation requires interactive permission." },
        extraArgs: {
          "max-model-request-retries": "0",
          ...(req.effort ? { "reasoning-effort": req.effort } : {}),
        },
        spawnQoderCLIProcess: (options) => {
          const managed = spawnManaged(options.command, options.args, options.cwd ?? req.cwd, options.env);
          managed.child.stderr.resume();
          return managed.child;
        },
      },
    });
    this.active.set(req.runId, { execution, abortController });
    let sessionId = req.externalSessionId;
    let result: any;
    const abort = () => {
      void execution.interrupt().catch(() => abortController.abort());
    };
    req.signal.addEventListener("abort", abort, { once: true });
    try {
      req.signal.throwIfAborted();
      for await (const event of execution) {
        req.signal.throwIfAborted();
        if (event.type === "result" || (event.type === "system" && event.subtype === "init")) {
          if (event.session_id && sessionId && event.session_id !== sessionId)
            throw new Error("Qoder returned a different session.");
          if (event.session_id) {
            sessionId = event.session_id;
            emit({ type: "session", externalSessionId: sessionId });
          }
        }
        if (event.type === "result") {
          result = event;
          break;
        }
        recorder.receive(event);
      }
      if (!sessionId) throw new Error("Qoder returned no session ID.");
      if (result?.is_error || result?.subtype !== "success")
        throw new Error(
          result?.errors?.join("\n") ?? result?.result ?? "Qoder returned no successful result.",
        );
      if (!result.result?.trim()) throw new Error("Qoder returned an empty answer.");
      const nativeTurn = await this.userTurn(req.cwd, sessionId, prompt, startedAt).catch(() => undefined);
      if (nativeTurn) emit({ type: "native_turn", externalTurnId: nativeTurn });
      return {
        externalSessionId: sessionId,
        answer: result.result.trim(),
        model: req.model,
        effort: req.effort,
        touchedFiles: [...recorder.touchedFiles],
      };
    } finally {
      req.signal.removeEventListener("abort", abort);
      await execution.close();
      this.active.delete(req.runId);
    }
  }
  private async userTurn(cwd: string, sessionId: string, prompt: string, startedAt: number) {
    if (!/^[a-f\d-]{36}$/i.test(sessionId)) return;
    const path = join(claudeProjectDirectory(this.history.profile, cwd), sessionId + ".jsonl"),
      info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink()) return;
    const tail = new JsonlTail(path),
      matches = new Set<string>();
    for (;;) {
      const batch = await tail.read();
      if (batch.reset) matches.clear();
      for (const { value } of batch.entries) {
        const row = value as any;
        if (
          row?.type !== "user" ||
          row.isSidechain ||
          row.isMeta ||
          typeof row.uuid !== "string" ||
          Date.parse(row.timestamp) < startedAt - 1000
        )
          continue;
        const content = row.message?.content;
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .filter((part) => part?.type === "text")
                  .map((part) => part.text)
                  .join("\n\n")
              : "";
        if (text === prompt) matches.add(row.uuid);
      }
      if (!batch.hasMore) break;
    }
    if (matches.size === 1) return matches.values().next().value;
  }
  async cancelTurn(id: string, force = false) {
    const active = this.active.get(id);
    if (force) active?.abortController.abort();
    else await active?.execution.interrupt().catch(() => active.abortController.abort());
  }
  async dispose() {
    await this.history.dispose();
    await Promise.allSettled(
      [...this.active.values()].map(async (active) => {
        active.abortController.abort();
        await active.execution.close();
      }),
    );
  }
}
