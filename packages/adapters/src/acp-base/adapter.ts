import { HubError, type AgentCapabilities } from "@agentdeck/protocol";
import type { AgentAdapter, AdapterTurnEvent, AdapterTurnRequest, HubMcpConnectionInfo } from "../types.js";
import { choices, configOption, createAcp, setOption } from "./client.js";
import { acpEventRecorder } from "./events.js";
import { createHash } from "node:crypto";
import { WarmPool, type WarmWorker } from "../warm-pool.js";

interface Worker extends WarmWorker {
  acp: ReturnType<typeof createAcp>;
  sessionId?: string;
  sessionOpen?: boolean;
  initialized?: any;
  receive?: (event: any) => void;
}

export interface AcpProvider {
  agentType: string;
  find(): Promise<string | undefined>;
  args: string[];
  effortId: string;
  mode?: string;
  supportsPermissionChange: boolean;
  releaseSessionOnIdle?: boolean;
  env(edit: boolean, hub?: HubMcpConnectionInfo): NodeJS.ProcessEnv;
  decodeModel(value: string): string;
  modelIds?(command: string, cwd: string, signal: AbortSignal): Promise<string[]>;
}

export class AcpAdapter implements AgentAdapter {
  readonly agentType: string;
  private readonly active = new Map<string, { acp: ReturnType<typeof createAcp>; sessionId?: string }>();
  constructor(
    private readonly provider: AcpProvider,
    private readonly pool = new WarmPool(),
  ) {
    this.agentType = provider.agentType;
  }

  protected nativeTurnId(_sessionId: string, _prompt: string, _startedAt: number): string | undefined {
    return undefined;
  }

  async detectInstallation() {
    const executablePath = await this.provider.find();
    return {
      installed: Boolean(executablePath),
      executablePath,
      issues: executablePath
        ? []
        : [
            `Install ${this.agentType} or set AGENTDECK_${this.agentType.toUpperCase().replaceAll("-", "_")}_PATH.`,
          ],
    };
  }
  private async requireCommand() {
    const command = await this.provider.find();
    if (!command) throw new HubError("CLI_NOT_FOUND", `${this.agentType} is not installed.`);
    return command;
  }

  async discoverCapabilities(
    cwd: string,
    opts: { model?: string; signal?: AbortSignal } = {},
  ): Promise<AgentCapabilities> {
    const command = await this.requireCommand();
    const signal = opts.signal ?? AbortSignal.timeout(30000);
    const acp = createAcp(command, this.provider.args, cwd, this.provider.env(false), () => {});
    let sessionId: string | undefined;
    try {
      await acp.initialize(signal);
      let session = await acp.request("session/new", { cwd, mcpServers: [] }, signal);
      sessionId = session.sessionId;
      if (!sessionId) throw new Error("The Agent returned no ACP session ID.");
      const modelChoices = choices(configOption(session, "model"));
      const defaultModel = this.provider.decodeModel(configOption(session, "model")?.currentValue ?? "");
      const available = this.provider.modelIds
        ? await this.provider.modelIds(command, cwd, signal)
        : modelChoices.map((choice) => this.provider.decodeModel(choice.value));
      const selected = opts.model ?? defaultModel;
      const wireModel = modelChoices.find(
        (choice) => this.provider.decodeModel(choice.value) === selected,
      )?.value;
      if (opts.model && !available.includes(opts.model))
        throw new HubError("UNSUPPORTED_MODEL", `${this.agentType} does not offer ${opts.model}.`);
      session = await setOption(acp, sessionId, session, "model", wireModel ?? opts.model, signal);
      const effort = configOption(session, this.provider.effortId);
      return {
        agentType: this.agentType,
        supportsMultiSession: true,
        supportsStreaming: true,
        supportsCancel: true,
        supportsModelSwitchOnResume: true,
        supportsPermissionChangeOnResume: this.provider.supportsPermissionChange,
        supportsMcpInjection: true,
        models: [...new Set(available)].filter(Boolean).map((id) => ({
          id,
          displayName: id,
          isDefault: id === defaultModel,
          efforts: id === selected ? choices(effort).map((choice) => choice.value) : [],
          defaultEffort: id === selected ? effort?.currentValue : undefined,
        })),
        permissionModes: ["read_only", "edit", "plan"],
        executionProfiles: {
          default: { description: "Provider defaults", nativeMapping: "native defaults" },
          quick: { description: "Use the lowest available effort", nativeMapping: "first supported effort" },
          deep: { description: "Use the highest available effort", nativeMapping: "last supported effort" },
          plan_first: { description: "Read-only planning", nativeMapping: "read-only ACP session" },
        },
        slashCommands: [],
        ...(this.agentType === "opencode"
          ? {
              diagnostics: [
                "Bounded edit permission enables file tools but does not grant terminal execution. Use a sandboxed coordinator to run tests.",
              ],
            }
          : {}),
      };
    } finally {
      await acp.close(sessionId);
    }
  }

  async startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void) {
    const command = await this.requireCommand();
    const recorder = acpEventRecorder(req.runId, emit);
    const signature = createHash("sha256")
      .update(JSON.stringify([command, req.cwd, req.edit, req.hub ?? null]))
      .digest("hex");
    const create = (): Worker => {
      const acp = createAcp(
        command,
        this.provider.args,
        req.cwd,
        this.provider.env(req.edit, req.hub),
        (event) => worker.receive?.(event),
      );
      const worker: Worker = {
        acp,
        get pid() {
          return acp.pid;
        },
        isAlive: acp.isAlive,
        close: () => acp.close(worker.sessionOpen ? worker.sessionId : undefined),
      };
      return worker;
    };
    let lease = await this.pool.acquire(
      req.instanceId,
      req.sessionId,
      this.agentType,
      signature,
      create,
      req.signal,
    );
    if (lease.value.sessionId && lease.value.sessionId !== req.externalSessionId) {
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
      acp = worker.acp;
    const state = { acp, sessionId: req.externalSessionId ?? undefined };
    let recording = false,
      succeeded = false;
    // Loading a native session can replay old messages. Only the prompt phase
    // of the exact leased session belongs to this dispatched turn.
    worker.receive = (event) => {
      if (recording && event.sessionId === state.sessionId) recorder.receive(event);
    };
    this.active.set(req.runId, state);
    const cancel = () => {
      void acp.cancel(state.sessionId).catch(() => {});
    };
    req.signal.addEventListener("abort", cancel, { once: true });
    try {
      const initialized = (worker.initialized ??= await acp.initialize(req.signal));
      const support = initialized.agentCapabilities?.sessionCapabilities;
      if (req.externalSessionId && !support?.resume && !initialized.agentCapabilities?.loadSession)
        throw new HubError("RESUME_UNSUPPORTED", "This Agent version does not support ACP session recovery.");
      const method = req.externalSessionId
        ? support?.resume
          ? "session/resume"
          : "session/load"
        : "session/new";
      let session = await acp.request(
        method,
        {
          cwd: req.cwd,
          mcpServers: mcpServers(req.hub),
          ...(req.externalSessionId ? { sessionId: req.externalSessionId } : {}),
        },
        req.signal,
      );
      state.sessionId = req.externalSessionId ?? session.sessionId;
      if (
        !state.sessionId ||
        (req.externalSessionId && session.sessionId && session.sessionId !== req.externalSessionId)
      )
        throw new Error("The Agent returned an unexpected session ID.");
      worker.sessionId = state.sessionId;
      worker.sessionOpen = true;
      emit({ type: "session", externalSessionId: state.sessionId });
      session = await setOption(acp, state.sessionId, session, "mode", this.provider.mode, req.signal);
      const wireModel =
        choices(configOption(session, "model")).find(
          (choice) => this.provider.decodeModel(choice.value) === req.model,
        )?.value ?? req.model;
      session = await setOption(acp, state.sessionId, session, "model", wireModel, req.signal);
      session = await setOption(
        acp,
        state.sessionId,
        session,
        this.provider.effortId,
        req.effort,
        req.signal,
      );
      const model = this.provider.decodeModel(configOption(session, "model")?.currentValue ?? "");
      const effort = configOption(session, this.provider.effortId)?.currentValue;
      emit({ type: "selection", model, effort });
      const task =
        req.profile === "plan_first"
          ? "Plan the requested work using read-only tools.\n\n" + req.prompt
          : req.prompt;
      const prompt = task.startsWith("/") ? "Task\n\n" + task : task;
      const startedAt = Date.now();
      let result;
      recording = true;
      try {
        result = await acp.request(
          "session/prompt",
          { sessionId: state.sessionId, prompt: [{ type: "text", text: prompt }] },
          req.signal,
        );
      } finally {
        recording = false;
        const externalTurnId = this.nativeTurnId(state.sessionId, prompt, startedAt);
        if (externalTurnId) emit({ type: "native_turn", externalTurnId });
      }
      req.signal.throwIfAborted();
      if (result.stopReason !== "end_turn")
        throw new Error(`${this.agentType} stopped with ${result.stopReason ?? "no stop reason"}.`);
      if (!recorder.answer.trim()) throw new Error("The Agent returned an empty answer.");
      succeeded = true;
      return {
        externalSessionId: state.sessionId,
        answer: recorder.answer.trim(),
        model,
        effort,
        touchedFiles: [...recorder.files],
      };
    } finally {
      req.signal.removeEventListener("abort", cancel);
      recording = false;
      worker.receive = undefined;
      // Task-scoped MCP credentials expire at turn completion. Their process
      // is retired so a subsequent turn cannot inherit a stale MCP client.
      let keep = succeeded && !req.signal.aborted && !req.hub;
      if (keep && this.provider.releaseSessionOnIdle) {
        if (!worker.initialized?.agentCapabilities?.sessionCapabilities?.close) keep = false;
        else
          try {
            await acp.request(
              "session/close",
              { sessionId: worker.sessionId },
              AbortSignal.any([req.signal, AbortSignal.timeout(1500)]),
            );
            worker.sessionOpen = false;
          } catch {
            keep = false;
          }
      }
      try {
        if (req.signal.aborted) await acp.cancel(state.sessionId, true);
      } finally {
        try {
          await lease.release(keep);
        } finally {
          this.active.delete(req.runId);
        }
      }
    }
  }

  async cancelTurn(runId: string, force = false) {
    const state = this.active.get(runId);
    await state?.acp.cancel(state.sessionId, force);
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
  async dispose() {
    await this.pool.dispose();
  }
}

function mcpServers(hub?: HubMcpConnectionInfo) {
  if (!hub) return [];
  return [
    {
      name: "agent_hub",
      command: hub.nodePath,
      args: [hub.shimPath],
      env: [
        { name: "AGENTDECK_RUNTIME_FILE", value: hub.runtimeFile },
        { name: "AGENTDECK_INSTANCE_ID", value: hub.instanceId },
        { name: "AGENTDECK_TOKEN", value: hub.token },
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
      ],
    },
  ];
}
