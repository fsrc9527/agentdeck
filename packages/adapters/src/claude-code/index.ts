import { randomUUID, type UUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Query, Options } from "@anthropic-ai/claude-agent-sdk";
import { HubError, type AgentCapabilities } from "@agentdeck/protocol";
import { executable, executeFile, findExecutable, invocation, spawnManaged } from "../process.js";
import { sdkEventRecorder } from "../sdk-events.js";
import type {
  AgentAdapter,
  AdapterTurnEvent,
  AdapterTurnRequest,
  HistoryEvent,
  HistoryScope,
} from "../types.js";
import { desktopModelIds, providerEfforts, providerOptions, selectedProvider } from "./provider.js";
import { ClaudeHistory } from "./history.js";

function claudeInPrefix(prefix: string) {
  const pkg = join(prefix, "node_modules", "@anthropic-ai", "claude-code");
  return [join(pkg, "bin", "claude.exe"), join(pkg, "cli.js")].find(executable);
}

async function npmPrefix() {
  const npm = findExecutable("npm", ["npm.cmd"]);
  if (!npm) return;
  const call = invocation(npm, ["config", "get", "prefix"], process.cwd(), process.env);
  try {
    const { stdout } = await executeFile(call.file, call.args, { ...call.options, timeout: 3000 });
    const prefix = stdout.trim();
    if (isAbsolute(prefix)) return prefix;
  } catch {
    // The CLI can still be available in a default global prefix.
  }
}

async function findClaudeCode() {
  const windows = process.platform === "win32";
  const command = findExecutable("claude-code", windows ? ["claude.exe", "claude.cmd"] : ["claude"], [
    process.env.CLAUDE_CODE_CLI_PATH,
  ]);
  if (!windows) return command;
  // A standard npm shim sits alongside the installed package. Use that entry directly.
  if (command)
    return basename(command).toLowerCase() === "claude.cmd"
      ? (claudeInPrefix(dirname(command)) ?? command)
      : command;
  const appData = process.env.APPDATA;
  for (const prefix of [appData && join(appData, "npm"), dirname(process.execPath)]) {
    if (!prefix) continue;
    const shim = join(prefix, "claude.cmd");
    const candidate = claudeInPrefix(prefix) ?? (executable(shim) ? shim : undefined);
    if (candidate) return candidate;
  }
  const prefix = await npmPrefix();
  if (prefix) {
    const shim = join(prefix, "claude.cmd");
    return claudeInPrefix(prefix) ?? (executable(shim) ? shim : undefined);
  }
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly agentType = "claude-code";
  private readonly history = new ClaudeHistory();
  private readonly active = new Map<string, { execution: Query; abortController: AbortController }>();

  async listSessions(instanceId: string) {
    return (await this.history.listSessions(instanceId)).map((session) => this.historySelection(session));
  }
  readSessionMeta(instanceId: string, id: string) {
    const session = this.history.session(instanceId, id);
    return session && this.historySelection(session);
  }
  readSessionTurns(instanceId: string, id: string) {
    return this.history.readSessionTurns(instanceId, id);
  }
  async readNativeHistory(instanceId: string, id: string) {
    const source = await this.history.readNativeHistory(instanceId, id);
    if (source) return { ...source, metadata: this.historySelection(source.metadata) };
  }
  watchExternalChanges(instanceId: string, callback: (event: HistoryEvent) => void, scope: HistoryScope) {
    return this.history.watch(instanceId, callback, scope);
  }
  updateHistoryScope(instanceId: string, scope: HistoryScope) {
    this.history.updateScope(instanceId, scope);
  }
  private historySelection<T extends { currentModel: string | null }>(session: T): T {
    // Gateway response names can identify an upstream model without identifying the configured alias.
    // Keep Hub's known selector on owned sessions; do not guess a provider route from that response name.
    if (session.currentModel && selectedProvider() === "cc-switch-desktop") {
      try {
        if (!desktopModelIds().includes(session.currentModel)) return { ...session, currentModel: null };
      } catch {
        return { ...session, currentModel: null };
      }
    }
    return session;
  }

  private async command() {
    const command = await findClaudeCode();
    if (!command)
      throw new HubError(
        "CLI_NOT_FOUND",
        "Install the native Claude Code CLI or set AGENTDECK_CLAUDE_CODE_PATH.",
      );
    return command;
  }
  async detectInstallation() {
    try {
      return { installed: true, executablePath: await this.command() };
    } catch (error) {
      return { installed: false, issues: [(error as Error).message] };
    }
  }

  private spawn: NonNullable<Options["spawnClaudeCodeProcess"]> = (options) => {
    const managed = spawnManaged(options.command, options.args, options.cwd ?? process.cwd(), options.env);
    managed.child.stderr.resume();
    return managed.child;
  };

  async discoverCapabilities(
    cwd: string,
    opts: { model?: string; signal?: AbortSignal } = {},
  ): Promise<AgentCapabilities> {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const provider = selectedProvider();
    const connection = providerOptions(opts.model);
    const command = await this.command();
    const abortController = new AbortController();
    const signal = opts.signal ?? AbortSignal.timeout(30000);
    const abort = () => abortController.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const input = Promise.withResolvers<void>();
    const execution = query({
      prompt: (async function* () {
        await input.promise;
      })(),
      options: {
        pathToClaudeCodeExecutable: command,
        cwd,
        ...connection,
        env: {
          ...connection.env,
          ...(connection.model ? { ANTHROPIC_CUSTOM_MODEL_OPTION: connection.model } : {}),
        },
        abortController,
        persistSession: false,
        strictMcpConfig: true,
        permissionMode: "dontAsk",
        tools: [],
        extraArgs: { "safe-mode": null },
        spawnClaudeCodeProcess: this.spawn,
      },
    });
    try {
      signal.throwIfAborted();
      const available = await execution.supportedModels();
      const names =
        provider === "cc-switch-desktop"
          ? desktopModelIds()
          : [
              ...new Set(
                available.flatMap((model) => [
                  model.value,
                  ...(model.resolvedModel ? [model.resolvedModel] : []),
                ]),
              ),
            ];
      const requested = opts.model ?? connection.model;
      const models = names.map((id) => {
        const selector = id.replace(/\s*\[1m\]$/i, "");
        const match =
          available.find((model) => model.value === id) ??
          available.find((model) => model.resolvedModel === id) ??
          available.find(
            (model) =>
              model.value === selector || model.resolvedModel?.replace(/\s*\[1m\]$/i, "") === selector,
          );
        return {
          id,
          displayName: id,
          isDefault: requested ? id === requested : id === names[0],
          efforts: providerEfforts(provider, match?.resolvedModel ?? id, match?.supportedEffortLevels ?? []),
        };
      });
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
          default: { description: "Provider defaults", nativeMapping: "configured Claude Code provider" },
          quick: { description: "Lowest supported effort", nativeMapping: "SDK effort" },
          deep: { description: "Highest supported effort", nativeMapping: "SDK effort" },
          plan_first: { description: "Read-only planning", nativeMapping: "permissionMode plan" },
          autonomous_goal: {
            description: "Persistent task with acceptance criteria",
            nativeMapping: "goal instructions with Hub timeout",
          },
        },
        slashCommands: [],
      };
    } finally {
      signal.removeEventListener("abort", abort);
      input.resolve();
      execution.close();
    }
  }

  async startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void) {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const sessionId = req.externalSessionId ?? randomUUID();
    const connection = providerOptions(req.model);
    const tools = req.edit ? ["Read", "Grep", "Glob", "Edit", "Write"] : ["Read", "Grep", "Glob"];
    const abortController = new AbortController();
    const input = Promise.withResolvers<void>();
    const recorder = sdkEventRecorder(req.runId, emit);
    let result: any;
    let actualModel = connection.model;
    const hub = req.hub;
    const execution = query({
      prompt: (async function* () {
        yield {
          type: "user" as const,
          uuid: req.runId as UUID,
          message: {
            role: "user" as const,
            content: [
              {
                type: "text" as const,
                text:
                  req.profile === "autonomous_goal"
                    ? "Complete the following goal, verify the acceptance criteria, and continue until finished.\n\n" +
                      req.prompt
                    : req.prompt,
              },
            ],
          },
          session_id: sessionId,
          parent_tool_use_id: null,
        };
        await input.promise;
      })(),
      options: {
        pathToClaudeCodeExecutable: await this.command(),
        cwd: req.cwd,
        ...connection,
        abortController,
        effort: req.effort as Options["effort"],
        ...(req.externalSessionId ? { resume: sessionId } : { sessionId }),
        strictMcpConfig: true,
        tools,
        allowedTools: [...tools, ...(hub ? ["mcp__agent_hub__*"] : [])],
        disallowedTools: hub ? [] : ["mcp__*"],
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
        permissionMode: req.profile === "plan_first" ? "plan" : "dontAsk",
        includePartialMessages: true,
        settings: hub ? { disableAllHooks: true } : undefined,
        extraArgs: hub ? {} : { "safe-mode": null },
        spawnClaudeCodeProcess: this.spawn,
      },
    });
    this.active.set(req.runId, { execution, abortController });
    const abort = () => {
      void execution.interrupt().catch(() => abortController.abort());
    };
    req.signal.addEventListener("abort", abort, { once: true });
    try {
      req.signal.throwIfAborted();
      emit({ type: "session", externalSessionId: sessionId });
      emit({ type: "native_turn", externalTurnId: req.runId });
      for await (const event of execution) {
        req.signal.throwIfAborted();
        if (event.type === "system" && event.subtype === "init") {
          if (event.session_id !== sessionId) throw new Error("Claude Code returned a different session.");
          if (hub) {
            const server = event.mcp_servers.find((server) => server.name === "agent_hub");
            const hubTools = event.tools.filter((name) => name.startsWith("mcp__agent_hub__"));
            emit({
              type: "tool",
              step: {
                stepId: req.runId + ":hub-connection",
                toolName: "agent_hub connection",
                kind: "mcp",
                status: server?.status === "connected" && hubTools.length ? "ok" : "error",
                outputFull: JSON.stringify({ server: server ?? null, tools: hubTools }),
              },
            });
            if (server?.status !== "connected" || !hubTools.length)
              throw new HubError(
                "MCP_CONNECTION_FAILED",
                "Claude Code did not expose the injected agent_hub tools.",
                "Inspect the agent_hub connection step for the reported server state.",
              );
          }
          actualModel = event.model ?? actualModel;
          emit({ type: "selection", model: actualModel, effort: req.effort });
        }
        if (event.type === "result") {
          result = event;
          break;
        }
        recorder.receive(event);
      }
      if (result?.is_error || result?.subtype !== "success")
        throw new Error(
          result?.errors?.join("\n") ?? result?.result ?? "Claude Code returned no successful result.",
        );
      if (!result.result?.trim()) throw new Error("Claude Code returned an empty answer.");
      return {
        externalSessionId: sessionId,
        answer: result.result.trim(),
        model: actualModel,
        effort: req.effort,
        touchedFiles: [...recorder.touchedFiles],
      };
    } finally {
      req.signal.removeEventListener("abort", abort);
      input.resolve();
      execution.close();
      this.active.delete(req.runId);
    }
  }

  async cancelTurn(id: string, force = false) {
    const active = this.active.get(id);
    if (force) active?.abortController.abort();
    else await active?.execution.interrupt().catch(() => active.abortController.abort());
  }
  async dispose() {
    await this.history.dispose();
    for (const active of this.active.values()) {
      active.abortController.abort();
      active.execution.close();
    }
  }
}
