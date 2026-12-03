import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentCapabilities } from "@agentdeck/protocol";
import type { AgentAdapter, AdapterTurnEvent, AdapterTurnRequest, AdapterTurnResult } from "../types.js";

export class MockAdapter implements AgentAdapter {
  readonly agentType = "mock";
  readonly sessions = new Map<string, string[]>();
  readonly running = new Set<string>();
  maxConcurrent = 0;
  constructor(private readonly duration = 120) {}

  async detectInstallation() {
    return { installed: true, version: "test-only" };
  }

  async discoverCapabilities(): Promise<AgentCapabilities> {
    return {
      agentType: this.agentType,
      supportsMultiSession: true,
      supportsStreaming: true,
      supportsCancel: true,
      supportsModelSwitchOnResume: true,
      supportsPermissionChangeOnResume: true,
      supportsMcpInjection: true,
      models: [
        {
          id: "mock/fast",
          displayName: "Mock Fast",
          isDefault: true,
          efforts: ["low", "high"],
          defaultEffort: "low",
        },
        { id: "mock/deep", displayName: "Mock Deep", efforts: ["medium", "high"], defaultEffort: "medium" },
      ],
      permissionModes: ["read_only", "edit", "plan"],
      executionProfiles: {
        default: { description: "Deterministic local fixture", nativeMapping: "mock" },
        quick: { description: "Fast fixture", nativeMapping: "low" },
        deep: { description: "Deep fixture", nativeMapping: "high" },
        plan_first: { description: "Read-only planning", nativeMapping: "read_only" },
      },
      slashCommands: [],
    };
  }

  async startTurn(
    req: AdapterTurnRequest,
    emit: (event: AdapterTurnEvent) => void,
  ): Promise<AdapterTurnResult> {
    const sessionId = req.externalSessionId ?? randomUUID();
    const history = this.sessions.get(sessionId) ?? [];
    this.sessions.set(sessionId, history);
    this.running.add(req.runId);
    this.maxConcurrent = Math.max(this.maxConcurrent, this.running.size);
    try {
      emit({ type: "session", externalSessionId: sessionId });
      emit({ type: "selection", model: req.model, effort: req.effort });
      const step = {
        stepId: randomUUID(),
        toolName: "MockRead",
        kind: "read" as const,
        target: "fixture.txt",
        status: "running" as const,
      };
      emit({ type: "tool", step });
      await delay(this.duration, undefined, { signal: req.signal });
      req.signal.throwIfAborted();
      history.push(req.prompt);
      const answer = `Mock reply ${history.length}\n\n${history.join("\n\n")}`;
      emit({ type: "tool", step: { ...step, status: "ok", outputFull: "deterministic fixture output" } });
      emit({ type: "text", text: answer });
      return { externalSessionId: sessionId, answer, model: req.model, effort: req.effort };
    } finally {
      this.running.delete(req.runId);
    }
  }

  async cancelTurn() {}
}
