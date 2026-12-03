import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityAdapter, catalogModels } from "../src/antigravity/index.js";
import { AntigravityClient } from "../src/antigravity/client.js";
import { nativeToolStep, publicStepText, touchedFile } from "../src/antigravity/events.js";

const catalog = {
  models: {
    "test-low": { displayName: "Test Low", model: "MODEL_LOW" },
    "test-high": { displayName: "Test High", model: "MODEL_HIGH" },
    "completion-only": { displayName: "Completion", model: "MODEL_COMPLETION" },
  },
  groupedModels: {
    test: {
      displayName: "Test",
      supportedThinkingLevels: [
        { thinkingSuffix: "low" },
        { thinkingSuffix: "high" },
        { thinkingSuffix: "unsupported" },
      ],
    },
  },
  defaultAgentModelId: "test-high",
  agentModelSorts: [{ groups: [{ modelIds: ["test-low", "test-high"] }] }],
};

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(
  options: {
    html?: boolean;
    generator?: string;
    rpcError?: string;
    commands?: string[];
    slashError?: string;
    fault?: "tool" | "terminal";
  } = {},
) {
  const temporaryRoot = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, "agentdeck-antigravity-protocol-"));
  cleanup.push(async () => {
    expect(dirname(await realpath(directory))).toBe(temporaryRoot);
    await rm(directory, { recursive: true, force: true });
  });
  const requests: Array<{ method: string; body: any }> = [];
  let configuration: any;
  let cancelled = false;
  const server = createServer(async (request, response) => {
    expect(request.headers["x-codeium-csrf-token"]).toBe("fixture-secret");
    if (options.html) {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html>Not a Connect endpoint</html>");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const method = request.url!.split("/").at(-1)!;
    requests.push({ method, body });
    response.setHeader("content-type", "application/json");
    if (options.rpcError) {
      response.statusCode = 501;
      response.end(JSON.stringify({ message: options.rpcError }));
      return;
    }
    if (method === "GetSlashCommands" && options.slashError) {
      response.statusCode = 501;
      response.end(JSON.stringify({ message: options.slashError }));
      return;
    }
    let result: unknown = {};
    switch (method) {
      case "GetAvailableModels":
        result = { response: catalog };
        break;
      case "GetMcpServerStates":
        result = {
          states: [
            { spec: { serverName: "agent_hub" }, status: "MCP_SERVER_STATUS_READY" },
            { spec: { serverName: "unrelated" }, status: "MCP_SERVER_STATUS_READY" },
          ],
        };
        break;
      case "GetSlashCommands":
        result = {
          commands: (options.commands ?? ["goal", "plan"]).map((name) => ({
            info: { name, type: "SLASH_COMMAND_TYPE_SYSTEM", modelFacingText: `Native ${name} behavior` },
            description: name,
          })),
        };
        break;
      case "ListProjects":
        result = { projectIds: ["fixture-project"] };
        break;
      case "ReadProjects":
        result = {
          projects: {
            "fixture-project": {
              id: "fixture-project",
              projectResources: { resources: [{ folderUri: pathToFileURL(directory).href }] },
            },
          },
        };
        break;
      case "CreateConversation":
        result = { conversation: { id: "fixture-conversation" } };
        break;
      case "SendUserCascadeMessage":
        configuration = body.cascadeConfig;
        break;
      case "GetCascadeTrajectorySteps":
        result = {
          steps: [
            {
              type: "CORTEX_STEP_TYPE_USER_INPUT",
              status: "CORTEX_STEP_STATUS_DONE",
              userInput: { userConfig: configuration },
            },
            ...(options.fault === "tool"
              ? [
                  {
                    type: "CORTEX_STEP_TYPE_MCP_TOOL",
                    status: "CORTEX_STEP_STATUS_ERROR",
                    error: { userErrorMessage: "Invalid timeout" },
                    mcpTool: {
                      serverName: "agent_hub",
                      toolCall: { name: "hub_wait_tasks" },
                      resultString: "Invalid timeout",
                    },
                  },
                ]
              : options.fault === "terminal"
                ? [
                    {
                      type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
                      status: "CORTEX_STEP_STATUS_ERROR",
                      errorMessage: { error: { userErrorMessage: "Generation failed" } },
                    },
                  ]
                : []),
            {
              type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
              status: "CORTEX_STEP_STATUS_DONE",
              metadata: {
                generatorModel: options.generator ?? configuration?.plannerConfig.requestedModel.model,
              },
              plannerResponse: { response: "CONFIRMED", rawThinking: "PRIVATE" },
            },
          ],
        };
        break;
      case "GetConversation":
        result = { id: "fixture-conversation", state: { runState: "RUN_STATE_IDLE" } };
        break;
      case "CancelCascadeInvocation":
      case "ForceStopCascadeTree":
        cancelled = true;
        break;
    }
    response.end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as { port: number }).port;
  await mkdir(join(directory, "daemon"));
  await writeFile(
    join(directory, "daemon", `hub_${port}.json`),
    JSON.stringify({ httpPort: port, pid: process.pid, csrfToken: "fixture-secret", lsVersion: "fixture" }),
  );
  const previous = process.env.AGENTDECK_ANTIGRAVITY_DATA_DIR;
  process.env.AGENTDECK_ANTIGRAVITY_DATA_DIR = directory;
  cleanup.push(async () => {
    if (previous === undefined) delete process.env.AGENTDECK_ANTIGRAVITY_DATA_DIR;
    else process.env.AGENTDECK_ANTIGRAVITY_DATA_DIR = previous;
  });
  const adapter = new AntigravityAdapter();
  cleanup.push(() => adapter.dispose());
  return {
    directory,
    adapter,
    requests,
    port,
    get cancelled() {
      return cancelled;
    },
  };
}

describe("Antigravity native protocol", () => {
  it("keeps all MCP, shell and external URL permissions disabled on background tasks", async () => {
    const f = await fixture();
    await f.adapter.startTurn(
      {
        runId: "worker",
        instanceId: "test",
        sessionId: "session",
        externalSessionId: null,
        cwd: f.directory,
        model: "test",
        effort: "high",
        edit: false,
        profile: "default",
        nativeOverrides: {},
        prompt: "Read project",
        signal: AbortSignal.timeout(5000),
      },
      () => {},
    );
    const config = f.requests.find((request) => request.method === "SendUserCascadeMessage")!.body
      .cascadeConfig.plannerConfig;
    expect(
      config.toolConfig.permissionConfig.effectiveGrants.allow.every(
        (grant: string) => !grant.startsWith("mcp("),
      ),
    ).toBe(true);
    expect(config.toolConfig.permissionConfig.effectiveGrants.deny).toEqual(
      expect.arrayContaining(["mcp(*)", "command(*)", "read_url(*)", "write_file(*)"]),
    );
  });
  it("offers only the actual agent models and thinking variants", () => {
    expect(catalogModels(catalog)).toEqual([
      { id: "test", displayName: "Test", efforts: ["low", "high"], defaultEffort: "high", isDefault: true },
    ]);
  });

  it("discovers real native goal/plan support without inventing commands on older engines", async () => {
    const supported = await fixture();
    const capabilities = await supported.adapter.discoverCapabilities(supported.directory, {
      signal: AbortSignal.timeout(5000),
    });
    expect(capabilities.slashCommands).toEqual([
      { command: "/goal", description: "goal", triggerMechanism: "api_field" },
      { command: "/plan", description: "plan", triggerMechanism: "api_field" },
    ]);
    expect(capabilities.executionProfiles.autonomous_goal?.nativeMapping).toContain("native /goal");
    expect(
      supported.requests.find((request) => request.method === "GetSlashCommands")?.body.cascadeConfig
        .plannerConfig.requestedModel.model,
    ).toBe("MODEL_HIGH");
    const missing = await fixture({ commands: [] });
    const older = await missing.adapter.discoverCapabilities(missing.directory, {
      signal: AbortSignal.timeout(5000),
    });
    expect(older.slashCommands).toEqual([]);
    expect(older.executionProfiles.autonomous_goal).toBeUndefined();
  });

  it.each(["goal", "plan"])(
    "sends the discovered /%s as a native context item and preserves the user's text",
    async (name) => {
      const f = await fixture();
      await f.adapter.startTurn(
        {
          runId: "native-command",
          instanceId: "test",
          sessionId: "test-session",
          externalSessionId: null,
          cwd: f.directory,
          model: "test",
          effort: "high",
          edit: false,
          profile: name === "goal" ? "autonomous_goal" : "plan_first",
          nativeOverrides: {},
          prompt: "Only CONFIRMED",
          signal: AbortSignal.timeout(5000),
        },
        () => {},
      );
      expect(f.requests.find((request) => request.method === "SendUserCascadeMessage")?.body.items).toEqual([
        {
          item: {
            slashCommand: {
              info: { name, type: "SLASH_COMMAND_TYPE_SYSTEM", modelFacingText: `Native ${name} behavior` },
            },
          },
        },
        { text: "Only CONFIRMED" },
      ]);
    },
  );

  it("keeps model discovery usable when the native slash endpoint is unavailable", async () => {
    const f = await fixture({ slashError: "GetSlashCommands is unimplemented" });
    const capabilities = await f.adapter.discoverCapabilities(f.directory, {
      signal: AbortSignal.timeout(5000),
    });
    expect(capabilities.models.map((model) => model.id)).toEqual(["test"]);
    expect(capabilities.slashCommands).toEqual([]);
    expect(capabilities.executionProfiles.autonomous_goal).toBeUndefined();
    expect(capabilities.diagnostics?.join(" ")).toContain("GetSlashCommands is unimplemented");
  });

  it("rejects a native goal that disappeared after capability discovery", async () => {
    const f = await fixture({ commands: [] });
    await expect(
      f.adapter.startTurn(
        {
          runId: "missing-goal",
          instanceId: "test",
          sessionId: "test-session",
          externalSessionId: null,
          cwd: f.directory,
          model: "test",
          effort: "high",
          edit: false,
          profile: "autonomous_goal",
          nativeOverrides: {},
          prompt: "Only CONFIRMED",
          signal: AbortSignal.timeout(5000),
        },
        () => {},
      ),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_NATIVE_COMMAND" });
    expect(f.requests.some((request) => request.method === "SendUserCascadeMessage")).toBe(false);
  });

  it("rejects a live PID whose endpoint serves HTML with status 200", async () => {
    const f = await fixture({ html: true });
    await expect(AntigravityClient.discover(AbortSignal.timeout(2500), f.directory)).rejects.toMatchObject({
      code: "ANTIGRAVITY_NOT_RUNNING",
    });
  });

  it("redacts the native CSRF credential from service errors", async () => {
    const f = await fixture({ rpcError: "credential fixture-secret failed" });
    const client = new AntigravityClient({ pid: process.pid, httpPort: f.port, csrfToken: "fixture-secret" });
    await expect(
      client.request("language-server", "GetAvailableModels", {}, AbortSignal.timeout(1000)),
    ).rejects.toThrow("credential [redacted] failed");
  });

  it.each([true, false])(
    "checks the actual generator before reporting model selection (applied=%s)",
    async (applied) => {
      const f = await fixture({ generator: applied ? "MODEL_HIGH" : "MODEL_LOW" });
      const events: any[] = [];
      const promise = f.adapter.startTurn(
        {
          runId: "test-run",
          instanceId: "test",
          sessionId: "test-session",
          externalSessionId: null,
          cwd: f.directory,
          model: "test",
          effort: "high",
          edit: false,
          profile: "default",
          nativeOverrides: {},
          prompt: "Only CONFIRMED",
          signal: AbortSignal.timeout(5000),
        },
        (event) => events.push(event),
      );
      if (applied) {
        await expect(promise).resolves.toMatchObject({ model: "test", effort: "high", answer: "CONFIRMED" });
        expect(events.filter((e) => e.type === "selection")).toEqual([
          { type: "selection", model: "test", effort: "high" },
        ]);
      } else {
        await expect(promise).rejects.toMatchObject({ code: "ANTIGRAVITY_MODEL_NOT_APPLIED" });
        expect(events.some((e) => e.type === "selection")).toBe(false);
        expect(f.cancelled).toBe(true);
      }
      const sent = f.requests.find((r) => r.method === "SendUserCascadeMessage")!;
      expect(sent.body.cascadeConfig.plannerConfig.requestedModel.model).toBe("MODEL_HIGH");
      expect(JSON.stringify(events)).not.toContain("PRIVATE");
    },
  );

  it("keeps private planner metadata out of the shared transcript and tool details", () => {
    const step = {
      type: "CORTEX_STEP_TYPE_CODE_ACTION",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: { toolCall: { thinkingSignature: "PRIVATE" } },
      codeAction: { description: "Wrote the file" },
    };
    expect(JSON.stringify(nativeToolStep(step, "run", 2))).not.toContain("PRIVATE");
    expect(publicStepText({ plannerResponse: { rawThinking: "PRIVATE", response: "Public answer" } })).toBe(
      "Public answer",
    );
  });

  it.each(["tool", "terminal"] as const)(
    "keeps recoverable tool errors separate from native turn failures (%s)",
    async (fault) => {
      const f = await fixture({ fault }),
        events: any[] = [];
      const turn = f.adapter.startTurn(
        {
          runId: "recover",
          instanceId: "test",
          sessionId: "session",
          externalSessionId: null,
          cwd: f.directory,
          model: "test",
          effort: "high",
          edit: false,
          profile: "default",
          nativeOverrides: {},
          prompt: "Recover",
          signal: AbortSignal.timeout(5000),
        },
        (event) => events.push(event),
      );
      if (fault === "tool") {
        await expect(turn).resolves.toMatchObject({ answer: "CONFIRMED" });
        expect(
          events.some(
            (event) =>
              event.type === "tool" &&
              event.step.status === "error" &&
              event.step.error === "Invalid timeout",
          ),
        ).toBe(true);
        expect(f.cancelled).toBe(false);
      } else {
        await expect(turn).rejects.toMatchObject({
          code: "ANTIGRAVITY_TURN_FAILED",
          message: "Generation failed",
        });
        expect(f.cancelled).toBe(true);
      }
    },
  );

  it("tracks the path and tool name from a completed native write while ignoring denied writes", () => {
    const step = {
      type: "CORTEX_STEP_TYPE_CODE_ACTION",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: {
        toolCall: {
          name: "write_file",
          argumentsJson: JSON.stringify({ Path: "D:\\project\\note.txt", Content: "done" }),
          thinkingSignature: "PRIVATE",
        },
      },
      codeAction: { description: "Wrote note.txt" },
    };
    expect(nativeToolStep(step, "run", 2)).toMatchObject({
      toolName: "write_file",
      target: "D:\\project\\note.txt",
      kind: "edit",
      status: "ok",
    });
    expect(touchedFile(step)).toBe("D:\\project\\note.txt");
    expect(
      touchedFile({ ...step, status: "CORTEX_STEP_STATUS_ERROR", error: { userErrorMessage: "Denied" } }),
    ).toBeUndefined();
  });
});
