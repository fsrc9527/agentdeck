import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HubError, type AgentCapabilities, type NormalizedToolStep } from "@agentdeck/protocol";
import { discoverDesktops, matchesDesktop } from "@agentdeck/win-dock/catalog";
import { SqliteSessionHistory } from "../history/sqlite.js";
import { toolKind } from "../history/transcript.js";
import { JsonRpcProcess } from "../json-rpc.js";
import { executable } from "../process.js";
import type { AdapterTurnEvent, AdapterTurnRequest, AgentAdapter } from "../types.js";
import { WarmPool } from "../warm-pool.js";

interface Selection {
  providerId: string;
  modelId: string;
  options?: { reasoningLevel?: string };
}
interface Snapshot {
  session: { sessionId: string };
  settings: {
    model: {
      current?: Selection;
      available: Array<{
        ref: Selection;
        label: string;
        disabledReason?: string;
        reasoning?: { levels: Array<{ value: string }>; defaultLevel?: string };
      }>;
    };
    thoughtLevel: { current?: string };
  };
}
const readTools = ["Read", "Glob", "Grep"];
const writeTools = ["mcp__agentdeck_files__write_file", "mcp__agentdeck_files__edit_file"];
const denyTools = (edit: boolean) => ["Write", "Edit", ...(edit ? [] : ["mcp__*"])];
const policy = (cwd: string, edit: boolean) => ({
  titleGenerationEnabled: false,
  offPeakToolEnabled: false,
  dynamicWorkflowEnabled: false,
  toolAllowlist: edit ? [...readTools, ...writeTools] : readTools,
  toolDenylist: denyTools(edit),
  mcpServers: [
    {
      name: "agentdeck_files",
      isolation: "workspace",
      protocolVersion: "legacy",
      command: process.execPath,
      args: [join(dirname(fileURLToPath(import.meta.url)), "agentdeck-files-mcp.mjs")],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "AGENTDECK_WORKSPACE_ROOT", value: cwd },
        { name: "AGENTDECK_WORKSPACE_WRITE", value: edit ? "1" : "0" },
      ],
    },
  ],
});
const modelId = (selection?: Selection) => selection && selection.providerId + "/" + selection.modelId;
const workspace = (cwd: string) => ({ workspacePath: cwd, workspaceKey: cwd });

let cachedInstallation: { expires: number; result: ReturnType<typeof findZCode> } | undefined;
async function findZCode() {
  const command =
    process.env.AGENTDECK_ZCODE_PATH ??
    (await discoverDesktops()).find((desktop) => desktop.agentType === "zcode")?.executablePath;
  if (!executable(command) || !matchesDesktop("zcode", command))
    throw new HubError("CLI_NOT_FOUND", "未检测到 ZCode Desktop 的可执行文件。");
  const resources = join(dirname(command), "resources");
  const script = join(resources, "glm", "zcode.cjs"),
    builtin = join(resources, "config", "provider", "zcode-builtin.json");
  if (!executable(script) || !executable(builtin))
    throw new HubError("CLI_NOT_FOUND", "ZCode 安装目录缺少内置 app-server 或模型配置。");
  return { command, script, builtin };
}
function installation() {
  if (!cachedInstallation || cachedInstallation.expires < Date.now()) {
    cachedInstallation = { expires: Date.now() + 30000, result: findZCode() };
  }
  return cachedInstallation.result;
}

export async function startZCodeRuntime(cwd: string) {
  return spawnRuntime(await installation(), cwd);
}
function spawnRuntime(
  { command, script, builtin }: Awaited<ReturnType<typeof findZCode>>,
  cwd: string,
  edit = false,
) {
  const userRoot = process.env.ZCODE_DATA_BASE_DIR || homedir();
  const server = new JsonRpcProcess(command, [script, "app-server", "--surface", "desktop"], cwd, {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
    ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE: builtin,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE:
      process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ??
      join(userRoot, ".zcode", "v2", "provider_config.json"),
  });
  server.on("request", ({ id, method, params }) => {
    if (!server.isAlive()) return;
    if (method === "session/requestRuntimePreferences") {
      server.respond(id, {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      });
    } else if (method === "interaction/requestPermission") {
      const allowed = edit && writeTools.includes(params?.toolName);
      server.respond(id, { decision: allowed ? "allow" : "deny" });
    } else if (method === "interaction/requestProviderRuntimeHeaders") {
      // Use the native standalone provider credentials. The desktop host does
      // not need to hand an account token to AgentDeck.
      server.respond(id, { headersApplied: false });
    } else {
      server.respond(id, undefined, {
        code: -32601,
        message: "This request requires an interactive ZCode host.",
      });
    }
  });
  return server;
}

function currentSettings(snapshot: Snapshot) {
  const selection = snapshot.settings.model.current;
  return {
    model: modelId(selection),
    effort: selection?.options?.reasoningLevel ?? snapshot.settings.thoughtLevel.current,
  };
}

export class ZCodeAdapter implements AgentAdapter {
  readonly agentType = "zcode";
  private readonly history = new SqliteSessionHistory(
    process.env.ZCODE_SESSION_DB_PATH ??
      join(process.env.ZCODE_DATA_BASE_DIR || homedir(), ".zcode", "cli", "db", "db.sqlite"),
    this.agentType,
  );
  listSessions = this.history.listSessions.bind(this.history);
  readSessionTurns = this.history.readSessionTurns.bind(this.history);
  readNativeHistory = this.history.readNativeHistory.bind(this.history);
  watchExternalChanges = this.history.watch.bind(this.history);
  updateHistoryScope = this.history.updateScope.bind(this.history);
  private readonly active = new Map<string, { rpc: JsonRpcProcess; sessionId?: string }>();
  constructor(private readonly pool = new WarmPool()) {}

  async detectInstallation() {
    try {
      return { installed: true, executablePath: (await installation()).command };
    } catch (error) {
      return { installed: false, issues: [(error as Error).message] };
    }
  }

  async discoverCapabilities(
    cwd: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AgentCapabilities> {
    const signal = options.signal ?? AbortSignal.timeout(30000),
      rpc = await startZCodeRuntime(cwd);
    let ephemeralId: string | undefined;
    try {
      const snapshot: Snapshot = await rpc.request(
        "session/create",
        { workspace: workspace(cwd), mode: "plan", persistence: "deferred", ...policy(cwd, false) },
        signal,
      );
      ephemeralId = snapshot.session.sessionId;
      const { available, current } = snapshot.settings.model;
      const models = available
        .filter((model) => !model.disabledReason)
        .map(({ ref, label, reasoning }) => ({
          id: modelId(ref)!,
          displayName: label,
          isDefault: modelId(ref) === modelId(current),
          efforts: reasoning?.levels.map((level) => level.value) ?? [],
          defaultEffort: reasoning?.defaultLevel,
        }));
      return {
        agentType: this.agentType,
        models,
        permissionModes: ["read_only", "edit", "plan"],
        supportsMultiSession: true,
        supportsStreaming: true,
        supportsCancel: true,
        supportsMcpInjection: false,
        supportsModelSwitchOnResume: true,
        supportsPermissionChangeOnResume: true,
        slashCommands: [],
        executionProfiles: {
          default: { description: "ZCode model defaults", nativeMapping: "session settings" },
          plan_first: { description: "Read-only plan", nativeMapping: "read tools" },
        },
        diagnostics: models.length
          ? []
          : ["ZCode 未返回可用模型。请登录 ZCode CLI 或在 ZCode 模型设置中配置可用的供应商后重试。"],
      };
    } finally {
      if (ephemeralId)
        await rpc
          .request(
            "session/close",
            { sessionId: ephemeralId, expectedPersistence: "deferred" },
            AbortSignal.timeout(1600),
          )
          .catch(() => {});
      await rpc.close();
    }
  }

  async startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void) {
    const { signal } = req;
    const args = { workspace: workspace(req.cwd), ...policy(req.cwd, req.edit) };
    const { titleGenerationEnabled, ...resumeArgs } = args;
    const runtime = await installation();
    const signature = JSON.stringify([runtime, req.cwd, req.edit]);
    const lease = await this.pool.acquire(
      req.instanceId,
      req.sessionId,
      this.agentType,
      signature,
      () => spawnRuntime(runtime, req.cwd, req.edit),
      signal,
    );
    const rpc = lease.value;
    const active: { rpc: JsonRpcProcess; sessionId?: string } = { rpc };
    this.active.set(req.runId, active);
    let keep = false;
    const abort = () => {
      void this.cancelTurn(req.runId).catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const snapshot: Snapshot = await rpc.request(
        req.externalSessionId ? "session/resume" : "session/create",
        req.externalSessionId
          ? { ...resumeArgs, sessionId: req.externalSessionId }
          : {
              ...resumeArgs,
              titleGenerationEnabled,
              mode: req.edit ? "edit" : "plan",
              persistence: "deferred",
            },
        signal,
      );
      const sessionId = snapshot.session.sessionId;
      if (!sessionId || (req.externalSessionId && req.externalSessionId !== sessionId))
        throw new Error("ZCode returned a different session ID.");
      active.sessionId = sessionId;
      if (
        !snapshot.settings.model.available.some((model) => !model.disabledReason) &&
        !snapshot.settings.model.current
      ) {
        throw new HubError(
          "AUTH_REQUIRED",
          "ZCode 未返回可用模型。请在 ZCode 中登录或配置可用的模型供应商。",
        );
      }
      emit({ type: "session", externalSessionId: sessionId });
      let settings = snapshot;
      if (req.effort || (req.model && req.model !== modelId(snapshot.settings.model.current))) {
        const model = snapshot.settings.model.available.find(
          (item) => modelId(item.ref) === req.model && !item.disabledReason,
        );
        const selection = model?.ref ?? (req.model ? undefined : snapshot.settings.model.current);
        if (!selection) throw new HubError("UNSUPPORTED_MODEL", "ZCode 不支持所选模型。");
        const effort =
          req.effort ??
          selection.options?.reasoningLevel ??
          model?.reasoning?.defaultLevel ??
          model?.reasoning?.levels[0]?.value;
        settings = await rpc.request(
          "session/setModel",
          {
            sessionId,
            model: { ...selection, ...(effort ? { options: { reasoningLevel: effort } } : {}) },
            persistAsWorkspaceLastUsed: false,
          },
          signal,
        );
      }
      const selected = currentSettings(settings);
      if (req.effort && selected.effort !== req.effort)
        throw new HubError("UNSUPPORTED_EFFORT", "ZCode 未确认指定的推理档位。");
      if (req.model && selected.model !== req.model)
        throw new HubError("UNSUPPORTED_MODEL", "ZCode 未确认指定的模型。");
      emit({ type: "selection", ...selected });
      if (req.edit) {
        const status = await rpc.request(
          "mcp/list",
          { workspace: args.workspace, mcpServers: args.mcpServers, mode: "connect" },
          AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        );
        if (status?.statuses?.agentdeck_files?.status !== "connected") {
          throw new HubError("EDIT_TOOLS_UNAVAILABLE", "ZCode 未能加载委派目录的受控写入工具。");
        }
      }
      await rpc.request("session/subscribe", { sessionId, deliveryKind: "desktop-continuous" }, signal);
      const answer = await this.prompt(rpc, sessionId, req, emit);
      keep = true;
      return { externalSessionId: sessionId, ...selected, ...answer };
    } finally {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) await this.cancelTurn(req.runId).catch(() => {});
      this.active.delete(req.runId);
      await lease.release(keep && !signal.aborted);
    }
  }

  private async prompt(
    rpc: JsonRpcProcess,
    sessionId: string,
    req: AdapterTurnRequest,
    emit: (event: AdapterTurnEvent) => void,
  ) {
    const { signal } = req,
      done = Promise.withResolvers<string>(),
      touchedFiles = new Set<string>();
    const steps = new Map<string, NormalizedToolStep>();
    const fail = (error: unknown) => done.reject(error);
    const abort = () => fail(signal.reason);
    const receive = ({ method, params }: { method: string; params?: any }) => {
      if (params?.sessionId !== sessionId) return;
      if (method === "state.updated" && params.reason === "prompt_failed")
        fail(new Error("ZCode could not complete the turn."));
      if (method !== "session/event") return;
      const event = params.payload;
      if (!event || (event.inputId && event.inputId !== req.runId)) return;
      switch (params.type) {
        case "model.streaming":
          if (event.kind === "text_delta" && typeof event.delta === "string")
            emit({ type: "text", text: event.delta });
          break;
        case "tool.updated": {
          const call = this.toolStep(event, steps);
          if (!call) break;
          emit({ type: "tool", step: call });
          if (call.kind === "edit" && call.status === "ok" && call.target)
            touchedFiles.add(resolve(req.cwd, call.target));
          break;
        }
        case "turn.started":
          if (typeof event.messageId === "string")
            emit({ type: "native_turn", externalTurnId: event.messageId });
          break;
        case "turn.completed":
          if (event.resultType === "success" && typeof event.response === "string" && event.response.trim())
            done.resolve(event.response.trim());
          else fail(new Error("ZCode did not return a successful response."));
          break;
        case "turn.failed":
          fail(new Error(event.error?.message ?? "ZCode failed to execute the turn."));
          break;
      }
    };
    void done.promise.catch(() => {});
    rpc.on("notification", receive).on("failure", fail);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const started = await rpc.request(
        "session/send",
        {
          sessionId,
          content:
            req.profile === "plan_first"
              ? "Plan the requested work using read-only tools.\n\n" + req.prompt
              : req.prompt,
          inputId: req.runId,
          toolDenylist: denyTools(req.edit),
        },
        signal,
      );
      if (!started?.accepted || started.sessionId !== sessionId)
        throw new Error("ZCode did not accept the prompt.");
      const answer = await done.promise;
      signal.throwIfAborted();
      return { answer, touchedFiles: [...touchedFiles] };
    } finally {
      rpc.off("notification", receive).off("failure", fail);
      signal.removeEventListener("abort", abort);
    }
  }

  private toolStep(event: any, previous: Map<string, NormalizedToolStep>) {
    if (typeof event.toolCallId !== "string") return;
    const before = previous.get(event.toolCallId),
      name = event.toolName ?? before?.toolName;
    if (typeof name !== "string") return;
    const input = event.input,
      target = input?.filePath ?? input?.file_path ?? input?.path ?? input?.pattern ?? before?.target;
    const status = ["completed", "succeeded", "ok"].includes(event.kind)
      ? "ok"
      : ["failed", "error", "denied"].includes(event.kind)
        ? "error"
        : event.kind === "cancelled"
          ? "cancelled"
          : "running";
    const outputFull = typeof event.output === "string" ? event.output : undefined;
    const kind = name.startsWith("mcp__agentdeck_files__") ? "edit" : toolKind(name);
    const step = {
      stepId: event.toolCallId,
      toolName: name,
      kind,
      status,
      outputFull,
      target: typeof target === "string" ? target : undefined,
    } as const;
    previous.set(step.stepId, step);
    return step;
  }

  async cancelTurn(runId: string, force = false) {
    const active = this.active.get(runId);
    if (!active) return;
    if (force || !active.sessionId) await active.rpc.force();
    else
      await active.rpc
        .request("session/stop", { sessionId: active.sessionId }, AbortSignal.timeout(1800))
        .catch(() => active.rpc.force());
  }
  async closeInstance(instanceId: string) {
    await this.pool.closeScope(instanceId);
  }
  async closeSession(instanceId: string, sessionId: string) {
    await this.pool.closeSession(instanceId, sessionId, this.agentType);
  }
  workerMetrics() {
    return this.pool.metrics(this.agentType);
  }
  async dispose() {
    await this.history.dispose();
    await this.pool.dispose();
  }
}
