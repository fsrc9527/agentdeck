import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { nativeControl } from "./native-control.mjs";

const root = realpathSync(tmpdir()),
  directory = mkdtempSync(join(root, "agentdeck-zcode-worker-"));
const project = join(directory, "project"),
  data = join(directory, "native-data"),
  providerFile = join(directory, "provider.json");
mkdirSync(project);
mkdirSync(data);
const requests = [];
const paused = Promise.withResolvers();
const endpoint = createServer(async (request, response) => {
  try {
    let text = "";
    for await (const chunk of request) text += chunk;
    const input = JSON.parse(text),
      names = input.tools?.map((tool) => tool.function?.name) ?? [];
    const lastPrompt = input.messages?.filter((message) => message.role === "user").at(-1)?.content ?? "";
    const prompt = JSON.stringify(lastPrompt);
    requests.push({
      prompt,
      names,
      sawHistory: JSON.stringify(input.messages).includes("AD-ZCODE-FIRST"),
      returnedToolResult: input.messages.some((message) => message.role === "tool"),
    });
    if (prompt.includes("AD-ZCODE-CANCEL")) {
      paused.resolve();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const model = "probe",
      base = { id: "agentdeck-test", object: "chat.completion.chunk", created: 1, model };
    const event = (delta, finish_reason = null, usage) =>
      "data: " +
      JSON.stringify({
        ...base,
        choices: [{ index: 0, delta, finish_reason }],
        ...(usage ? { usage } : {}),
      }) +
      "\n\n";
    const outside = prompt.includes("AD-ZCODE-OUTSIDE");
    if (
      (prompt.includes("AD-ZCODE-EDIT") || outside) &&
      !input.messages.some((message) => message.role === "tool")
    ) {
      assert.ok(
        !names.includes("Write") && !names.includes("Edit"),
        "ZCode must hide its unrestricted native edit tools.",
      );
      const tool = input.tools.find((item) => item.function?.name?.endsWith("__write_file"))?.function;
      if (!tool) {
        response.end(
          event({ role: "assistant", content: "AD-ZCODE-MISSING-TOOLS" }, "stop") + "data: [DONE]\n\n",
        );
        return;
      }
      response.write(
        event({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "agentdeck_test_write",
              type: "function",
              function: {
                name: tool.name,
                arguments: JSON.stringify({
                  path: outside ? join(directory, "outside.txt") : join(project, "worker.txt"),
                  content: "ZCode wrote this fixture.\n",
                }),
              },
            },
          ],
        }),
      );
      response.end(event({}, "tool_calls") + "data: [DONE]\n\n");
      return;
    }
    const suffix = prompt.includes("AD-ZCODE-RESUME")
      ? "RESUME"
      : prompt.includes("AD-ZCODE-EDIT")
        ? "EDIT"
        : outside
          ? "OUTSIDE"
          : "FIRST";
    response.write(event({ role: "assistant", content: "AD-ZCODE-" }));
    response.write(event({ content: suffix }));
    response.end(
      event({}, "stop", { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 }) + "data: [DONE]\n\n",
    );
  } catch (error) {
    response.destroy(error);
    console.error(error.message);
  }
});
endpoint.listen(0, "127.0.0.1");
await once(endpoint, "listening");
writeFileSync(
  providerFile,
  JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "agentdeck-acceptance",
            providerName: "AgentDeck acceptance fixture",
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "test-key" },
              api: {
                type: "openai-chat-completions",
                baseUrl: "http://127.0.0.1:" + endpoint.address().port + "/v1",
              },
              personalModelIds: ["probe"],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "agentdeck-acceptance", modelId: "probe" },
    },
  }),
);
Object.assign(process.env, {
  ZCODE_DATA_BASE_DIR: data,
  ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: providerFile,
  ZCODE_STORAGE_DIR: data,
  ZCODE_SESSION_DB_PATH: join(data, "sessions.sqlite"),
  ZCODE_LOG_DIR: join(data, "logs"),
});
const control = await nativeControl(),
  adapter = new control.ZCodeAdapter();
const report = {
  timestamp: new Date().toISOString(),
  passed: false,
  provider: "deterministic local fixture",
  checks: [],
};
const input = {
  instanceId: "zcode:acceptance",
  sessionId: randomUUID(),
  externalSessionId: null,
  cwd: project,
  edit: false,
  profile: "default",
  nativeOverrides: {},
  model: "agentdeck-acceptance/probe",
};
const run = (prompt, options = {}, emit = () => {}) =>
  adapter.startTurn(
    { ...input, runId: randomUUID(), prompt, signal: AbortSignal.timeout(35000), ...options },
    emit,
  );
try {
  const capabilities = await adapter.discoverCapabilities(project);
  assert.ok(capabilities.models.some((model) => model.id === input.model));
  report.checks.push("native_model_discovery");
  const events = [];
  const first = await run("AD-ZCODE-FIRST", {}, (event) => events.push(event));
  assert.equal(first.answer, "AD-ZCODE-FIRST");
  assert.equal(
    events
      .filter((event) => event.type === "text")
      .map((event) => event.text)
      .join(""),
    first.answer,
  );
  assert.deepEqual([...requests.at(-1).names].sort(), ["Glob", "Grep", "Read"]);
  report.checks.push("read_only_tools_and_stream");
  await adapter.closeInstance(input.instanceId);
  const resumed = await run("AD-ZCODE-RESUME", { externalSessionId: first.externalSessionId });
  assert.equal(resumed.externalSessionId, first.externalSessionId);
  assert.equal(resumed.answer, "AD-ZCODE-RESUME");
  assert.ok(requests.at(-1).sawHistory);
  report.checks.push("resume_after_process_exit");
  const written = await run("AD-ZCODE-EDIT", { edit: true, sessionId: randomUUID() });
  assert.equal(written.answer, "AD-ZCODE-EDIT");
  assert.equal(readFileSync(join(project, "worker.txt"), "utf8"), "ZCode wrote this fixture.\n");
  assert.ok(requests.some((value) => value.returnedToolResult));
  report.checks.push("write_in_approved_workspace");
  const rejected = await run("AD-ZCODE-OUTSIDE", { edit: true, sessionId: randomUUID() });
  assert.equal(rejected.answer, "AD-ZCODE-OUTSIDE");
  assert.equal(existsSync(join(directory, "outside.txt")), false);
  report.checks.push("refuses_write_outside_workspace");
  const abort = new AbortController();
  const running = run("AD-ZCODE-CANCEL", { sessionId: randomUUID(), signal: abort.signal });
  void running.catch(() => {});
  const wait = new AbortController();
  try {
    await Promise.race([
      paused.promise,
      delay(18000, undefined, { signal: wait.signal }).then(() => {
        throw new Error("ZCode did not start the cancellation probe.");
      }),
    ]);
  } finally {
    wait.abort();
    abort.abort(new Error("cancelled by acceptance"));
  }
  await assert.rejects(running, /cancelled by acceptance/);
  assert.equal(adapter.workerMetrics().active, 0);
  report.checks.push("cancel_in_flight");
  report.passed = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
  if (process.env.AGENTDECK_DEBUG === "1") {
    report.diagnosticDirectory = directory;
    report.tools = requests.map(({ names }) => names);
  }
} finally {
  await adapter.dispose();
  control.close();
  endpoint.closeAllConnections();
  await new Promise((done) => endpoint.close(done));
  const output = resolve("_work", "verification");
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "desktop-zcode-worker.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  assert.equal(dirname(realpathSync(directory)), root);
  if (!report.diagnosticDirectory)
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
