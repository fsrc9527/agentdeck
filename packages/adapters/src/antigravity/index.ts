import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { discoverDesktops } from "@agentdeck/win-dock/catalog";
import { HubError, type AgentCapabilities } from "@agentdeck/protocol";
import type { AgentAdapter, AdapterTurnEvent, AdapterTurnRequest, HistoryEvent } from "../types.js";
import { AntigravityClient } from "./client.js";
import { AntigravityHistory } from "./history.js";
import { nativeCommandItems, nativeSlashCommands } from "./features.js";
import { nativeToolStep, publicStepText, touchedFile, turnFailure, type NativeStep } from "./events.js";

interface ModelCatalog {
  models: Record<string, { displayName: string; model: string }>;
  groupedModels?: Record<
    string,
    { displayName: string; supportedThinkingLevels: Array<{ thinkingSuffix: string }> }
  >;
  agentModelSorts?: Array<{ groups: Array<{ modelIds: string[] }> }>;
  defaultAgentModelId: string;
}

export function catalogModels(catalog: ModelCatalog): AgentCapabilities["models"] {
  const result: AgentCapabilities["models"] = [];
  const grouped = new Set<string>();
  const agentIds = catalog.agentModelSorts?.flatMap((sort) => sort.groups.flatMap((group) => group.modelIds));
  const allowed = new Set(agentIds ?? Object.keys(catalog.models));
  for (const [id, group] of Object.entries(catalog.groupedModels ?? {})) {
    const efforts = group.supportedThinkingLevels
      .map((level) => level.thinkingSuffix)
      .filter((level) => catalog.models[`${id}-${level}`] && allowed.has(`${id}-${level}`));
    if (!efforts.length) continue;
    const defaultEffort =
      efforts.find((level) => `${id}-${level}` === catalog.defaultAgentModelId) ?? efforts[0];
    result.push({
      id,
      displayName: group.displayName,
      efforts,
      defaultEffort,
      isDefault: efforts.some((level) => `${id}-${level}` === catalog.defaultAgentModelId),
    });
    for (const level of efforts) grouped.add(`${id}-${level}`);
  }
  for (const [id, model] of Object.entries(catalog.models))
    if (!grouped.has(id) && allowed.has(id))
      result.push({
        id,
        displayName: model.displayName ?? id,
        efforts: [],
        isDefault: id === catalog.defaultAgentModelId,
      });
  return result;
}

export function turnConfiguration(req: AdapterTurnRequest, nativeModel: string) {
  // Modern native engines use permission resources; legacy forceDisable tool flags are ignored.
  // https://antigravity.google/docs/permissions
  const tools = {
    permissionConfig: {
      permissionsV2: true,
      effectivePermissionPreset: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
      effectiveGrants: {
        allow: [`read_file(${req.cwd})`, ...(req.edit ? [`write_file(${req.cwd})`] : [])],
        deny: [
          ...(!req.edit ? ["write_file(*)"] : []),
          "command(*)",
          "mcp(*)",
          "execute_url(*)",
          "download_url(*)",
          "read_url(*)",
        ],
      },
    },
  };
  return {
    plannerConfig: { requestedModel: { model: nativeModel }, toolConfig: tools },
    dynamicWorkspaceUris: [pathToFileURL(req.cwd).href],
  };
}

export class AntigravityAdapter implements AgentAdapter {
  readonly agentType = "antigravity";
  private readonly history = new AntigravityHistory();
  private readonly active = new Map<
    string,
    { client: AntigravityClient; conversationId?: string; stopping?: Promise<void> }
  >();

  listSessions(instanceId: string) {
    return this.history.listSessions(instanceId);
  }
  readSessionMeta(instanceId: string, id: string) {
    return this.history.session(instanceId, id);
  }
  readSessionTurns(instanceId: string, id: string) {
    return this.history.readSessionTurns(instanceId, id);
  }
  watchExternalChanges(instanceId: string, callback: (event: HistoryEvent) => void) {
    return this.history.watch(instanceId, callback);
  }

  async refreshHubMcp(removed = false) {
    const signal = AbortSignal.timeout(12000),
      client = await AntigravityClient.discover(signal);
    await client.request("language-server", "RefreshMcpServers", { serverName: "agent_hub" }, signal);
    while (true) {
      const response = await client.request("language-server", "GetMcpServerStates", {}, signal);
      const state = response.states?.find((state: any) => state.spec?.serverName === "agent_hub");
      if (removed && !state)
        return {
          state: "removed" as const,
          message: "Antigravity 已移除 agent_hub。",
          checkedAt: new Date().toISOString(),
        };
      if (!removed && state?.status === "MCP_SERVER_STATUS_READY")
        return {
          state: "connected" as const,
          message: "Antigravity 已加载 agent_hub。",
          toolCount: state.tools?.length ?? 0,
          checkedAt: new Date().toISOString(),
        };
      if (state?.status === "MCP_SERVER_STATUS_ERROR")
        return {
          state: "error" as const,
          message: state.error || "Antigravity 未能加载 agent_hub。",
          checkedAt: new Date().toISOString(),
        };
      await delay(200, undefined, { signal });
    }
  }

  async detectInstallation() {
    try {
      const client = await AntigravityClient.discover(AbortSignal.timeout(5000));
      const desktop = (await discoverDesktops()).find(({ agentType }) => agentType === this.agentType);
      return { installed: true, version: client.version, executablePath: desktop?.executablePath };
    } catch (error) {
      return { installed: false, issues: [(error as Error).message] };
    }
  }

  async discoverCapabilities(
    cwd: string,
    opts: { model?: string; signal?: AbortSignal } = {},
  ): Promise<AgentCapabilities> {
    const signal = opts.signal ?? AbortSignal.timeout(15000);
    const client = await AntigravityClient.discover(signal);
    const { response } = await client.request("language-server", "GetAvailableModels", {}, signal);
    if (!response?.models || !response.defaultAgentModelId)
      throw new HubError(
        "ANTIGRAVITY_MODEL_CATALOG_INVALID",
        "Antigravity did not return its current model catalog.",
      );
    const models = catalogModels(response);
    if (!models.length)
      throw new HubError(
        "ANTIGRAVITY_MODEL_CATALOG_INVALID",
        "Antigravity did not advertise any usable agent model.",
      );
    const model =
      models.find((model) => model.id === opts.model) ??
      models.find((model) => model.isDefault) ??
      models[0]!;
    const wireModel = response.groupedModels?.[model.id] ? `${model.id}-${model.defaultEffort}` : model.id;
    let commands: Awaited<ReturnType<typeof nativeSlashCommands>> = [];
    const diagnostics = ["Antigravity Desktop 的协作总线由 AgentDeck 登记。"];
    try {
      commands = await nativeSlashCommands(client, cwd, response.models[wireModel].model, signal);
    } catch (error) {
      signal.throwIfAborted();
      diagnostics.push(`Native slash command discovery failed: ${(error as Error).message}`);
    }
    const goal = commands.some((command) => command.info.name === "goal"),
      plan = commands.some((command) => command.info.name === "plan");
    return {
      agentType: this.agentType,
      supportsMultiSession: true,
      supportsStreaming: true,
      supportsCancel: true,
      supportsModelSwitchOnResume: true,
      supportsPermissionChangeOnResume: true,
      supportsMcpInjection: false,
      models,
      permissionModes: ["read_only", "edit", "plan"],
      executionProfiles: {
        default: {
          description: "Native conversation",
          nativeMapping: "ConversationService and SendUserCascadeMessage",
        },
        quick: { description: "Lower thinking level", nativeMapping: "provider model variant" },
        deep: { description: "Higher thinking level", nativeMapping: "provider model variant" },
        plan_first: {
          description: "Read-only planning",
          nativeMapping: plan
            ? "native /plan context item with read-only permissions"
            : "native permission rules and planning instructions",
        },
        ...(goal
          ? {
              autonomous_goal: {
                description: "Native goal execution",
                nativeMapping: "native /goal context item and persistent conversation",
              },
            }
          : {}),
      },
      slashCommands: commands.map((command) => ({
        command: "/" + command.info.name,
        description: command.description ?? command.info.name,
        triggerMechanism: "api_field" as const,
      })),
      diagnostics,
    };
  }

  private async project(client: AntigravityClient, cwd: string, signal: AbortSignal) {
    const { projectIds = [] } = await client.request("language-server", "ListProjects", {}, signal);
    const { projects = {} } = await client.request(
      "language-server",
      "ReadProjects",
      { ids: projectIds },
      signal,
    );
    const normalized = resolve(cwd).toLowerCase();
    for (const project of Object.values(projects) as any[]) {
      if (project.archived) continue;
      const resources = project.projectResources?.resources ?? [];
      // Native workspace defaults must not silently include another root from a multi-root project.
      if (resources.length !== 1) continue;
      for (const resource of resources) {
        const uri = resource.folderUri ?? resource.gitFolder?.folderUri;
        if (typeof uri !== "string" || !uri.startsWith("file:")) continue;
        if (resolve(fileURLToPath(uri)).toLowerCase() === normalized) return project.id as string;
      }
    }
    const id = randomUUID();
    await client.request(
      "language-server",
      "CreateProject",
      {
        backend: "BACKEND_TYPE_LOCAL",
        project: {
          id,
          name: `AgentDeck · ${cwd.split(/[\\/]/).at(-1)} · ${createHash("sha256").update(normalized).digest("hex").slice(0, 6)}`,
          projectResources: { resources: [{ folderUri: pathToFileURL(cwd).href }] },
        },
      },
      signal,
    );
    const response = await client.request("language-server", "ReadProject", { id }, signal);
    if (response.project?.id !== id)
      throw new HubError(
        "ANTIGRAVITY_PROJECT_CREATE_FAILED",
        "Antigravity did not confirm the new local project.",
      );
    return id;
  }

  async startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void) {
    if (req.hub)
      throw new HubError(
        "ANTIGRAVITY_MCP_INJECTION_UNSUPPORTED",
        "This Antigravity desktop service does not accept per-turn Hub MCP injection.",
        "Use the native desktop MCP setup for Master sessions.",
      );
    const client = await AntigravityClient.discover(req.signal);
    const active = {
      client,
      conversationId: req.externalSessionId ?? undefined,
      stopping: undefined as Promise<void> | undefined,
    };
    let completed = false;
    this.active.set(req.runId, active);
    const abort = () => {
      void this.cancelTurn(req.runId).catch(() => {});
    };
    req.signal.addEventListener("abort", abort, { once: true });
    try {
      req.signal.throwIfAborted();
      const { response: catalog }: { response: ModelCatalog } = await client.request(
        "language-server",
        "GetAvailableModels",
        {},
        req.signal,
      );
      const modelId = req.model ?? catalogModels(catalog).find((model) => model.isDefault)!.id;
      const wireModel = catalog.groupedModels?.[modelId]
        ? `${modelId}-${req.effort ?? catalogModels(catalog).find((model) => model.id === modelId)!.defaultEffort}`
        : modelId;
      if (!catalog.models[wireModel])
        throw new HubError(
          "UNSUPPORTED_MODEL",
          "Antigravity no longer offers the requested model and effort combination.",
        );
      if (!active.conversationId) {
        const projectId = await this.project(client, req.cwd, req.signal);
        // Create without a prompt. All permission overrides are installed with the first message.
        const { conversation } = await client.request(
          "conversations",
          "CreateConversation",
          {
            projectId,
            title: `AgentDeck · ${req.prompt.slice(0, 55)}`,
            tags: ["agent-hub"],
            model: wireModel,
            prompt: [],
          },
          req.signal,
        );
        if (!conversation?.id)
          throw new HubError(
            "ANTIGRAVITY_CONVERSATION_CREATE_FAILED",
            "Antigravity did not return a conversation ID.",
          );
        active.conversationId = conversation.id;
      }
      const cascadeId = active.conversationId!;
      emit({ type: "session", externalSessionId: cascadeId });
      const metadata = await client.request(
        "language-server",
        "GetConversationMetadata",
        { conversationId: cascadeId },
        req.signal,
      );
      const offset = metadata.numSteps ?? 0;
      const expectedGenerator = catalog.models[wireModel]!.model;
      const configuration = turnConfiguration(req, expectedGenerator);
      const goal = req.profile === "autonomous_goal" || req.nativeOverrides.slash_command === "/goal";
      const plan = req.profile === "plan_first" || req.nativeOverrides.slash_command === "/plan";
      if (plan && req.edit)
        throw new HubError("PLAN_IS_READ_ONLY", "Antigravity planning uses read-only tools.");
      const commands =
        goal || plan
          ? await nativeSlashCommands(client, req.cwd, expectedGenerator, req.signal, cascadeId)
          : [];
      const command = commands.find((command) => command.info.name === (goal ? "goal" : "plan"));
      if ((goal || req.nativeOverrides.slash_command) && !command)
        throw new HubError(
          "UNSUPPORTED_NATIVE_COMMAND",
          `Antigravity no longer advertises the requested ${goal ? "/goal" : "/plan"} command.`,
        );
      const items = command
        ? nativeCommandItems(command, req.prompt)
        : [
            {
              text: plan
                ? "Use read-only tools to produce a plan for this task.\n\n" + req.prompt
                : req.prompt,
            },
          ];
      await client.request(
        "language-server",
        "SendUserCascadeMessage",
        {
          cascadeId,
          items,
          cascadeConfig: configuration,
          blocking: false,
          propagateError: true,
          clientMessageId: req.runId,
        },
        req.signal,
      );
      // The same ID is retained in native userInput metadata and used by history reconciliation.
      emit({ type: "native_turn", externalTurnId: req.runId });
      const rendered = new Map<number, string>();
      const toolVersions = new Map<number, string>();
      const files = new Set<string>();
      let answer = "",
        idlePolls = 0,
        error: string | undefined,
        confirmed = false;
      while (true) {
        req.signal.throwIfAborted();
        const [conversationResponse, trajectory] = await Promise.all([
          client.request("conversations", "GetConversation", { conversationId: cascadeId }, req.signal),
          client.request(
            "language-server",
            "GetCascadeTrajectorySteps",
            { cascadeId, stepOffset: offset },
            req.signal,
          ),
        ]);
        const steps: NativeStep[] = trajectory.steps ?? [];
        for (let index = 0; index < steps.length; index++) {
          const step = steps[index]!;
          if (step.plannerResponse && step.metadata?.generatorModel) {
            if (step.metadata.generatorModel !== expectedGenerator)
              throw new HubError(
                "ANTIGRAVITY_MODEL_NOT_APPLIED",
                "Antigravity generated with a different model or thinking level than requested.",
              );
            if (!confirmed) {
              emit({ type: "selection", model: modelId, effort: req.effort });
              confirmed = true;
            }
          }
          const text = publicStepText(step);
          if (text) rendered.set(index, text);
          if (turnFailure(step)) error = turnFailure(step);
          const tool = nativeToolStep(step, req.runId, offset + index);
          if (tool) {
            const version = JSON.stringify(tool);
            if (toolVersions.get(index) !== version) {
              emit({ type: "tool", step: tool });
              toolVersions.set(index, version);
            }
          }
          const file = touchedFile(step);
          if (file) files.add(file);
        }
        const next = [...rendered.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, text]) => text)
          .join("\n\n");
        if (next.startsWith(answer) && next.length > answer.length)
          emit({ type: "text", text: next.slice(answer.length) });
        answer = next;
        const state = conversationResponse.state?.runState;
        if (state === "RUN_STATE_IDLE" && steps.length) idlePolls++;
        else idlePolls = 0;
        if (idlePolls >= 2) {
          if (error) throw new HubError("ANTIGRAVITY_TURN_FAILED", error);
          if (!answer.trim())
            throw new HubError(
              "ANTIGRAVITY_EMPTY_RESPONSE",
              "Antigravity completed without an assistant response.",
            );
          if (!confirmed)
            throw new HubError(
              "ANTIGRAVITY_MODEL_UNCONFIRMED",
              "Antigravity did not report the generator model used for this turn.",
            );
          if (files.size) emit({ type: "files", paths: [...files] });
          completed = true;
          return {
            externalSessionId: cascadeId,
            answer: answer.trim(),
            model: modelId,
            effort: req.effort,
            touchedFiles: [...files],
          };
        }
        await delay(250, undefined, { signal: req.signal });
      }
    } finally {
      req.signal.removeEventListener("abort", abort);
      if (!completed) await this.cancelTurn(req.runId).catch(() => {});
      this.active.delete(req.runId);
    }
  }

  async cancelTurn(id: string, force = false) {
    const active = this.active.get(id);
    if (!active?.conversationId) return;
    if (active.stopping) return active.stopping;
    active.stopping = (async () => {
      const signal = AbortSignal.timeout(1800);
      await active.client.request(
        "language-server",
        force ? "ForceStopCascadeTree" : "CancelCascadeInvocation",
        force
          ? { conversationId: active.conversationId }
          : { cascadeId: active.conversationId, killBackgroundTasks: true, notifyParent: true },
        signal,
      );
      while (true) {
        const conversation = await active.client.request(
          "conversations",
          "GetConversation",
          { conversationId: active.conversationId },
          signal,
        );
        if (conversation.state?.runState === "RUN_STATE_IDLE") return;
        await delay(40, undefined, { signal });
      }
    })();
    try {
      await active.stopping;
    } finally {
      active.stopping = undefined;
    }
  }
  async dispose() {
    await this.history.dispose();
    await Promise.allSettled([...this.active.keys()].map((id) => this.cancelTurn(id, true)));
  }
}
