import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { AdapterTurnRequest } from "../src/types.js";

const calls = vi.hoisted(() => [] as Array<{ method: string; params: any }>);
vi.mock("../../win-dock/src/catalog.js", () => ({
  discoverDesktops: async () => [{ agentType: "zcode", executablePath: "D:/Fixture/ZCode.exe" }],
  matchesDesktop: (_type: string, path: string) => path.endsWith("ZCode.exe"),
}));
vi.mock("../src/process.js", () => ({ executable: () => true }));
vi.mock("../src/json-rpc.js", () => ({
  JsonRpcProcess: class extends EventEmitter {
    isAlive() {
      return true;
    }
    respond() {}
    async close() {}
    async force() {}
    async request(method: string, params: any) {
      calls.push({ method, params });
      if (method === "mcp/list") return { statuses: { agentdeck_files: { status: "connected" } } };
      if (method === "session/send") {
        const { sessionId, inputId } = params;
        const notice = (type: string, payload: object) =>
          this.emit("notification", {
            method: "session/event",
            params: { sessionId, type, payload: { inputId, ...payload } },
          });
        notice("turn.started", { messageId: "zcode-input" });
        notice("model.streaming", { kind: "reasoning_delta", delta: "private reasoning" });
        notice("model.streaming", { kind: "text_delta", delta: "public answer" });
        notice("turn.completed", { resultType: "success", response: "public answer" });
        return { sessionId, accepted: true };
      }
      const ref = { providerId: "provider", modelId: "model", options: { reasoningLevel: "high" } };
      return {
        session: { sessionId: "sess_native" },
        settings: {
          model: {
            current: ref,
            available: [
              {
                ref,
                label: "Native model",
                reasoning: { levels: [{ value: "high" }], defaultLevel: "high" },
              },
            ],
          },
          thoughtLevel: { current: "high" },
        },
      };
    }
  },
}));

it("discovers native ZCode models, projects only public text and resumes with bounded write tools", async () => {
  const { ZCodeAdapter } = await import("../src/zcode/index.js");
  const adapter = new ZCodeAdapter(),
    cwd = process.cwd();
  const input: AdapterTurnRequest = {
    runId: "first",
    sessionId: "hub-session",
    instanceId: "zcode:worker",
    externalSessionId: null,
    cwd,
    prompt: "answer",
    model: "provider/model",
    effort: "high",
    edit: false,
    profile: "default",
    nativeOverrides: {},
    signal: new AbortController().signal,
  };
  const emit = vi.fn();
  try {
    const caps = await adapter.discoverCapabilities(cwd);
    expect(caps.models).toEqual([
      {
        id: "provider/model",
        displayName: "Native model",
        isDefault: true,
        efforts: ["high"],
        defaultEffort: "high",
      },
    ]);
    expect(await adapter.startTurn(input, emit)).toMatchObject({
      externalSessionId: "sess_native",
      answer: "public answer",
      effort: "high",
    });
    expect(calls.filter((call) => call.method === "session/create").at(-1)?.params.toolAllowlist).toEqual([
      "Read",
      "Glob",
      "Grep",
    ]);
    expect(emit.mock.calls.filter(([event]) => event.type === "text")).toEqual([
      [{ type: "text", text: "public answer" }],
    ]);
    expect(emit).toHaveBeenCalledWith({ type: "native_turn", externalTurnId: "zcode-input" });
    await adapter.startTurn(
      { ...input, runId: "second", edit: true, externalSessionId: "sess_native" },
      emit,
    );
    expect(calls.find((call) => call.method === "session/resume")?.params).toMatchObject({
      sessionId: "sess_native",
      toolAllowlist: [
        "Read",
        "Glob",
        "Grep",
        "mcp__agentdeck_files__write_file",
        "mcp__agentdeck_files__edit_file",
      ],
      toolDenylist: ["Write", "Edit"],
      mcpServers: [
        {
          name: "agentdeck_files",
          isolation: "workspace",
          env: expect.arrayContaining([{ name: "AGENTDECK_WORKSPACE_WRITE", value: "1" }]),
        },
      ],
    });
  } finally {
    await adapter.dispose();
  }
});
