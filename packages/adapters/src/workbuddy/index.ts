import { randomUUID } from "node:crypto";
import { HubError, type AgentCapabilities } from "@agentdeck/protocol";
import { choices, configOption } from "../acp-base/client.js";
import { acpEventRecorder } from "../acp-base/events.js";
import { createHttpAcp } from "../acp-base/http.js";
import type { AgentAdapter, AdapterTurnEvent, AdapterTurnRequest } from "../types.js";
import { findWorkBuddy, startWorkBuddy } from "./sidecar.js";
import { currentAccountId, registerDesktopSession } from "./desktop.js";
import { WorkBuddyHistory, workBuddyUserTurn } from "./history.js";

function models(session: any) {
  const options = choices(configOption(session, "model"));
  const available: string[] = options.length
    ? options.map((option) => option.value)
    : (session.models?.availableModels ?? []).map((model: any) => model.modelId);
  return {
    current: configOption(session, "model")?.currentValue ?? session.models?.currentModelId,
    available: [...new Set(available)],
  };
}
function efforts(session: any, model: string): { current?: string; available: string[] } {
  const entry = session.models?.availableModels?.find((entry: any) => entry.modelId === model);
  const available: string[] = entry?._meta?.effortOptions?.map((option: any) => option.value) ?? [];
  const current = configOption(session, "thought_level")?.currentValue;
  return {
    current: typeof current === "string" && available.includes(current) ? current : undefined,
    available,
  };
}

export class WorkBuddyAdapter implements AgentAdapter {
  readonly agentType = "workbuddy";
  private readonly history = new WorkBuddyHistory();
  listSessions = this.history.listSessions.bind(this.history);
  readSessionTurns = this.history.readSessionTurns.bind(this.history);
  readNativeHistory = this.history.readNativeHistory.bind(this.history);
  watchExternalChanges = this.history.watch.bind(this.history);
  updateHistoryScope = this.history.updateScope.bind(this.history);
  private readonly active = new Map<
    string,
    {
      worker: Awaited<ReturnType<typeof startWorkBuddy>>;
      acp: ReturnType<typeof createHttpAcp>;
      sessionId?: string;
    }
  >();

  async detectInstallation() {
    const installation = await findWorkBuddy();
    return {
      installed: Boolean(installation),
      executablePath: installation?.command,
      issues: installation ? [] : ["Install WorkBuddy or set AGENTDECK_WORKBUDDY_PATH."],
    };
  }

  async discoverCapabilities(
    cwd: string,
    opts: { model?: string; signal?: AbortSignal } = {},
  ): Promise<AgentCapabilities> {
    const signal = opts.signal ?? AbortSignal.timeout(30000);
    const worker = await startWorkBuddy({ runId: randomUUID(), cwd, edit: false, signal });
    const acp = createHttpAcp(worker);
    try {
      await acp.connect(signal);
      const session = await acp.request("session/new", { cwd, mcpServers: [] }, signal);
      const available = models(session);
      if (opts.model && !available.available.includes(opts.model))
        throw new HubError("UNSUPPORTED_MODEL", "This WorkBuddy model is unavailable.");
      return {
        agentType: this.agentType,
        supportsMultiSession: true,
        supportsStreaming: true,
        supportsCancel: true,
        supportsModelSwitchOnResume: true,
        supportsPermissionChangeOnResume: true,
        supportsMcpInjection: false,
        models: available.available.map((id) => ({
          id,
          displayName: id,
          isDefault: id === available.current,
          efforts: efforts(session, id).available,
          defaultEffort: id === available.current ? efforts(session, id).current : undefined,
        })),
        permissionModes: ["read_only", "edit", "plan"],
        executionProfiles: {
          default: { description: "WorkBuddy defaults", nativeMapping: "desktop account" },
          quick: { description: "Low effort", nativeMapping: "thought_level" },
          deep: { description: "High effort", nativeMapping: "thought_level" },
          plan_first: { description: "Read-only planning", nativeMapping: "plan" },
        },
        slashCommands: [],
      };
    } finally {
      await acp.close().catch(() => {});
      await worker.close();
    }
  }

  async startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void) {
    const startedAt = Date.now();
    const accountId = currentAccountId();
    const worker = await startWorkBuddy(req);
    const acp = createHttpAcp(worker);
    const active = { worker, acp, sessionId: req.externalSessionId ?? undefined };
    this.active.set(req.runId, active);
    const recorder = acpEventRecorder(req.runId, emit);
    const abort = () => {
      if (active.sessionId) void acp.cancel(active.sessionId).catch(() => {});
    };
    req.signal.addEventListener("abort", abort, { once: true });
    try {
      req.signal.throwIfAborted();
      await acp.connect(req.signal);
      const session = await acp.request(
        req.externalSessionId ? "session/load" : "session/new",
        {
          cwd: req.cwd,
          mcpServers: [],
          ...(req.externalSessionId ? { sessionId: req.externalSessionId } : {}),
        },
        req.signal,
      );
      active.sessionId = req.externalSessionId ?? session.sessionId;
      if (
        !active.sessionId ||
        (req.externalSessionId && session.sessionId && session.sessionId !== req.externalSessionId)
      )
        throw new Error("WorkBuddy returned a different session ID.");
      emit({ type: "session", externalSessionId: active.sessionId });
      const selected = models(session);
      const reasoning = efforts(session, selected.current);
      if (req.model && selected.current !== req.model)
        throw new Error("WorkBuddy did not confirm the requested model.");
      if (req.effort && reasoning.current !== req.effort)
        throw new Error("WorkBuddy did not confirm the requested effort.");
      const mode = req.edit ? "acceptEdits" : "plan";
      if (session.modes?.currentModeId !== mode) {
        const configured = await acp.request(
          "session/set_config_option",
          { sessionId: active.sessionId, configId: "mode", value: mode },
          req.signal,
        );
        if (configOption(configured, "mode")?.currentValue !== mode)
          throw new Error("WorkBuddy did not confirm the requested permission mode.");
      }
      emit({ type: "selection", model: selected.current, effort: reasoning.current });
      const result = await acp.request(
        "session/prompt",
        { sessionId: active.sessionId, prompt: [{ type: "text", text: req.prompt }] },
        req.signal,
        (update) => recorder.receive({ update }),
      );
      req.signal.throwIfAborted();
      if (result.stopReason !== "end_turn" || !recorder.answer.trim())
        throw new Error("WorkBuddy returned no complete response.");
      await acp.close();
      await worker.close();
      try {
        registerDesktopSession({
          accountId,
          sessionId: active.sessionId,
          cwd: req.cwd,
          prompt: req.prompt,
          startedAt,
          model: selected.current,
          updateModel: req.model !== undefined,
        });
      } catch (error) {
        throw new HubError(
          "DESKTOP_SYNC_FAILED",
          (error as Error).message,
          "The native response is preserved in the Hub transcript. Refresh WorkBuddy's session list after repairing its local database access.",
        );
      }
      const nativeTurn = await workBuddyUserTurn(req.cwd, active.sessionId, req.prompt, startedAt).catch(
        () => undefined,
      );
      if (nativeTurn) emit({ type: "native_turn", externalTurnId: nativeTurn });
      return {
        externalSessionId: active.sessionId,
        answer: recorder.answer.trim(),
        model: selected.current,
        effort: reasoning.current,
        touchedFiles: [...recorder.files],
      };
    } finally {
      req.signal.removeEventListener("abort", abort);
      if (req.signal.aborted && active.sessionId) await acp.cancel(active.sessionId).catch(() => {});
      await acp.close().catch(() => {});
      await worker.close();
      this.active.delete(req.runId);
    }
  }
  async cancelTurn(id: string, force = false) {
    const active = this.active.get(id);
    if (!active) return;
    if (force) await active.worker.force();
    else if (active.sessionId) await active.acp.cancel(active.sessionId).catch(() => {});
  }
  async dispose() {
    this.history.dispose();
    await Promise.allSettled([...this.active.values()].map((active) => active.worker.close()));
  }
}
