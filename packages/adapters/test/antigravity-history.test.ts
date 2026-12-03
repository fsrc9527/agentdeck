import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityHistory } from "../src/antigravity/history.js";
import { AntigravityHistoryDocument, historyModels } from "../src/antigravity/history-document.js";
import { JsonlTail } from "../src/history/jsonl.js";
import type { HistoryEvent } from "../src/types.js";
import type { NativeSession } from "../src/history/transcript.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
});
const time = "2026-12-02T02:00:00.000Z";
const catalog = {
  models: { "native-low": {}, "native-high": {} },
  groupedModels: {
    native: { supportedThinkingLevels: [{ thinkingSuffix: "low" }, { thinkingSuffix: "high" }] },
  },
};
function user(id: string, index: number, cwd: string) {
  return {
    type: "CORTEX_STEP_TYPE_USER_INPUT",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { executionId: `execution-${id}` },
    userInput: {
      clientMessageId: id,
      userConfig: { dynamicWorkspaceUris: [pathToFileURL(cwd).href], privateToken: "PRIVATE_CONFIG" },
      items: [{ text: "same prompt" }],
    },
  };
}
function assistant(id: string) {
  return {
    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { executionId: `execution-${id}` },
    plannerResponse: { response: "answer", rawThinking: "PRIVATE_THOUGHT" },
  };
}
function row(index: number, type: string, content: string, model = "native-high") {
  return { step_index: index, created_at: time, type, status: "DONE", content, model };
}

async function fixture() {
  const temporaryRoot = await realpath(tmpdir()),
    directory = await mkdtemp(join(temporaryRoot, "agentdeck-antigravity-history-"));
  cleanup.push(async () => {
    expect(dirname(await realpath(directory))).toBe(temporaryRoot);
    await rm(directory, { recursive: true, force: true });
  });
  const nativeId = randomUUID(),
    brain = join(directory, "brain", nativeId),
    logs = join(brain, ".system_generated", "logs"),
    project = join(directory, "project");
  await mkdir(logs, { recursive: true });
  await mkdir(project);
  const metadata: NativeSession = {
    externalSessionId: nativeId,
    title: "Native history fixture",
    cwd: project,
    createdAt: time,
    updatedAt: time,
    status: "idle",
  };
  const log = join(logs, "transcript.jsonl"),
    artifact = join(brain, "implementation_plan.md");
  const steps: any[] = [
    user("first-round", 0, project),
    assistant("first-round"),
    {
      type: "CORTEX_STEP_TYPE_VIEW_FILE",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: {
        executionId: "execution-first-round",
        toolCall: { name: "read_file", thinkingSignature: "PRIVATE_SIGNATURE" },
      },
      viewFile: { absolutePath: join(project, "note.txt"), content: "COMPLETE_NATIVE_TOOL_RESULT" },
    },
  ];
  const first = [
    row(
      0,
      "USER_INPUT",
      "<USER_REQUEST>\nsame prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>PRIVATE_SETUP</ADDITIONAL_METADATA>",
    ),
    row(1, "PLANNER_RESPONSE", "Native public answer"),
    row(2, "GENERIC", "COMPLETE_NATIVE_TOOL_RESULT"),
  ];
  await writeFile(log, first.map((value) => JSON.stringify(value)).join("\n") + "\n");
  await writeFile(artifact, "# Plan\nARTIFACT_INITIAL\n");
  let listed = true,
    bindingLag = false;
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    expect(request.headers["x-codeium-csrf-token"]).toBe("fixture-secret");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString()),
      method = request.url!.split("/").at(-1)!;
    requests.push(method);
    let result: unknown = {};
    switch (method) {
      case "ListConversations":
        result = {
          conversations: listed
            ? [
                {
                  id: nativeId,
                  annotations: { title: metadata.title },
                  metadata: { createTime: time, projectId: "project" },
                  state: { runState: "RUN_STATE_IDLE", updateTime: metadata.updatedAt },
                },
              ]
            : [],
        };
        break;
      case "ListProjects":
        result = { projectIds: ["project"] };
        break;
      case "ReadProjects":
        result = {
          projects: {
            project: { projectResources: { resources: [{ folderUri: pathToFileURL(project).href }] } },
          },
        };
        break;
      case "GetAvailableModels":
        result = { response: catalog };
        break;
      case "GetCascadeTrajectorySteps":
        result = { steps: steps.slice(input.stepOffset ?? 0, bindingLag ? 3 : undefined) };
        break;
    }
    response.setHeader("content-type", "application/json");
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
    JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: "fixture-secret" }),
  );
  const source = new AntigravityHistory(directory),
    events: HistoryEvent[] = [];
  let stop = source.watch("fixture", (event) => events.push(event));
  cleanup.push(() => source.dispose());
  await source.listSessions("fixture");
  return {
    directory,
    nativeId,
    log,
    artifact,
    metadata,
    project,
    steps,
    requests,
    source,
    events,
    close() {
      stop();
    },
    open() {
      stop = source.watch("fixture", (event) => events.push(event));
    },
    removeFromCatalog() {
      listed = false;
    },
    lag(value: boolean) {
      bindingLag = value;
    },
  };
}

describe("Antigravity public history", () => {
  it("keeps a recovered tool failure in history without failing the completed answer", () => {
    const metadata: NativeSession = {
      externalSessionId: "recovered",
      title: "Recovered",
      cwd: "D:\\fixture",
      createdAt: time,
      updatedAt: time,
      status: "idle",
    };
    const doc = new AntigravityHistoryDocument("recovered", metadata, historyModels(catalog));
    doc.bind(
      [
        user("round", 0, metadata.cwd),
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
        assistant("round"),
      ],
      0,
    );
    for (const value of [
      row(0, "USER_INPUT", "Recover"),
      { ...row(1, "GENERIC", "Invalid timeout"), status: "ERROR" },
      row(2, "PLANNER_RESPONSE", "Recovered answer"),
    ])
      expect(doc.accept(value)).toBe(true);
    doc.settle(metadata);
    expect(doc.transcript.turns[1]).toMatchObject({ status: "succeeded", text: "Recovered answer" });
    expect(doc.transcript.turns[1]?.toolSteps[0]).toMatchObject({
      status: "error",
      error: "Invalid timeout",
    });
  });
  it("uses native identities for repeated prompts and excludes setup, reasoning and per-turn configuration", () => {
    const cwd = join(tmpdir(), "native-history"),
      metadata = {
        externalSessionId: "test",
        title: "test",
        cwd,
        createdAt: time,
        updatedAt: time,
        status: "idle",
      };
    const doc = new AntigravityHistoryDocument("test", metadata, historyModels(catalog));
    doc.bind([user("first", 0, cwd), assistant("first"), user("second", 2, cwd), assistant("second")], 0);
    for (const value of [
      row(
        0,
        "USER_INPUT",
        "<USER_REQUEST>same prompt</USER_REQUEST><ADDITIONAL_METADATA>PRIVATE_SETUP</ADDITIONAL_METADATA>",
      ),
      row(1, "PLANNER_RESPONSE", "first answer"),
      row(2, "USER_INPUT", "same prompt"),
      row(3, "PLANNER_RESPONSE", "second answer"),
    ])
      expect(doc.accept(value)).toBe(true);
    doc.settle(metadata);
    expect(doc.transcript.turns.map((turn) => turn.externalTurnId)).toEqual([
      "first",
      "first",
      "second",
      "second",
    ]);
    expect(doc.transcript.turns.map((turn) => turn.text)).toEqual([
      "same prompt",
      "first answer",
      "same prompt",
      "second answer",
    ]);
    expect(doc.transcript.turns[3]).toMatchObject({ model: "native", effort: "high", status: "succeeded" });
    expect(JSON.stringify(doc.transcript.turns)).not.toContain("PRIVATE");
    expect(doc.accept(row(5, "USER_INPUT", "Not bound yet"))).toBe(false);
  });

  it("keeps native background executions under the initiating user turn and imports only public generic tool results", () => {
    const cwd = join(tmpdir(), "native-history"),
      metadata = {
        externalSessionId: "background",
        title: "test",
        cwd,
        createdAt: time,
        updatedAt: time,
        status: "idle",
      };
    const doc = new AntigravityHistoryDocument("background", metadata, historyModels(catalog));
    doc.bind(
      [
        user("human-round", 0, cwd),
        assistant("human-round"),
        {
          type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
          metadata: { executionId: "background-execution" },
          systemMessage: { message: "PRIVATE_SETUP" },
        },
        { ...assistant("unused"), metadata: { executionId: "background-execution" } },
        {
          type: "CORTEX_STEP_TYPE_GENERIC",
          status: "CORTEX_STEP_STATUS_DONE",
          metadata: {
            executionId: "background-execution",
            toolCall: {
              name: "read_file",
              argumentsJson: JSON.stringify({ Path: "note.txt" }),
              thinkingSignature: "PRIVATE_SIGNATURE",
            },
          },
          generic: { result: { output: "PUBLIC_GENERIC_RESULT" }, thinking: "PRIVATE_GENERIC" },
        },
      ],
      0,
    );
    for (const value of [
      row(0, "USER_INPUT", "Original task"),
      row(1, "PLANNER_RESPONSE", "First response"),
      row(2, "SYSTEM_MESSAGE", "PRIVATE_SETUP"),
      row(3, "PLANNER_RESPONSE", "Continuation"),
      row(4, "GENERIC", "PUBLIC_GENERIC_RESULT"),
    ])
      expect(doc.accept(value)).toBe(true);
    doc.settle(metadata);
    expect(doc.transcript.turns).toHaveLength(2);
    expect(doc.transcript.turns[1]).toMatchObject({
      externalTurnId: "human-round",
      text: "First response\n\nContinuation",
    });
    expect(doc.transcript.turns[1]?.toolSteps[0]).toMatchObject({
      toolName: "read_file",
      target: "note.txt",
      kind: "read",
      outputFull: '{"output":"PUBLIC_GENERIC_RESULT"}',
    });
    expect(JSON.stringify(doc.transcript.turns)).not.toContain("PRIVATE");
  });

  it("tails native rounds and artifacts, stops I/O when closed and reopens without duplicate native turns", async () => {
    const f = await fixture();
    const initial = await f.source.readSessionTurns("fixture", f.nativeId);
    expect(initial.map((turn) => turn.text)).toEqual([
      "same prompt",
      "Native public answer",
      "Artifact · implementation_plan.md",
    ]);
    expect(initial[1]!.toolSteps[0]!.outputFull).toContain("COMPLETE_NATIVE_TOOL_RESULT");
    expect(JSON.stringify(initial)).not.toContain("PRIVATE");
    expect(f.source.session("fixture", f.nativeId)).toMatchObject({
      currentModel: "native",
      currentEffort: "high",
      cwd: f.project,
    });
    const ids = initial.map((turn) => turn.turnId);
    f.close();
    await delay(100);
    const reads = vi.spyOn(JsonlTail.prototype, "read"),
      requestCount = f.requests.length;
    f.steps.push(user("second-round", 3, f.project), assistant("second-round"));
    await appendFile(
      f.log,
      [row(3, "USER_INPUT", "Desktop follow-up"), row(4, "PLANNER_RESPONSE", "Desktop reply", "native-low")]
        .map((value) => JSON.stringify(value))
        .join("\n") + "\n",
    );
    await delay(160);
    expect(reads).not.toHaveBeenCalled();
    expect(f.requests).toHaveLength(requestCount);
    expect(await f.source.readSessionTurns("fixture", f.nativeId)).toEqual([]);
    f.open();
    await f.source.listSessions("fixture");
    const next = await f.source.readSessionTurns("fixture", f.nativeId);
    expect(next).toHaveLength(5);
    expect(next.slice(0, 3).map((turn) => turn.turnId)).toEqual(ids);
    expect(next.at(-1)).toMatchObject({ text: "Desktop reply", effort: "low" });
    await writeFile(f.artifact, "# Plan\nARTIFACT_CHANGED\n");
    await expect
      .poll(
        async () =>
          (await f.source.readSessionTurns("fixture", f.nativeId)).find((turn) =>
            turn.externalTurnId.startsWith("artifact:"),
          )?.toolSteps[0]?.outputFull,
      )
      .toContain("ARTIFACT_CHANGED");
    await rm(f.artifact);
    await expect
      .poll(
        async () =>
          (await f.source.readSessionTurns("fixture", f.nativeId)).find((turn) =>
            turn.externalTurnId.startsWith("artifact:"),
          )?.toolSteps[0]?.status,
      )
      .toBe("cancelled");
    expect(JSON.stringify(await f.source.readSessionTurns("fixture", f.nativeId))).not.toContain(
      "ARTIFACT_CHANGED",
    );
  });

  it("retains pending rows until native IDs arrive and retries instead of guessing turn identities", async () => {
    const f = await fixture();
    f.lag(true);
    f.steps.push(user("delayed", 3, f.project), assistant("delayed"));
    await appendFile(
      f.log,
      JSON.stringify(row(3, "USER_INPUT", "Delayed native metadata")) +
        "\n" +
        JSON.stringify(row(4, "PLANNER_RESPONSE", "Eventually visible")) +
        "\n",
    );
    await expect(f.source.readSessionTurns("fixture", f.nativeId)).rejects.toMatchObject({
      code: "ANTIGRAVITY_HISTORY_BINDING_PENDING",
    });
    f.lag(false);
    const turns = await f.source.readSessionTurns("fixture", f.nativeId);
    expect(turns.slice(-2).map((turn) => turn.externalTurnId)).toEqual(["delayed", "delayed"]);
    expect(turns.at(-1)?.text).toBe("Eventually visible");
  });

  it("rebuilds rewrites with existing artifacts and removes native conversations absent from the catalog", async () => {
    const f = await fixture();
    await writeFile(
      f.log,
      JSON.stringify(row(0, "USER_INPUT", "Rewritten native question")) +
        "\n" +
        JSON.stringify(row(1, "PLANNER_RESPONSE", "Rewritten answer")) +
        "\n",
    );
    const turns = await f.source.readSessionTurns("fixture", f.nativeId);
    expect(turns.map((turn) => turn.text)).toEqual([
      "Rewritten native question",
      "Rewritten answer",
      "Artifact · implementation_plan.md",
    ]);
    expect(turns[2]!.toolSteps[0]!.outputFull).toContain("ARTIFACT_INITIAL");
    f.removeFromCatalog();
    await expect
      .poll(
        () => f.events.some((event) => event.type === "removed" && event.externalSessionId === f.nativeId),
        { timeout: 6000 },
      )
      .toBe(true);
    expect(await f.source.listSessions("fixture")).toEqual([]);
  });
});
