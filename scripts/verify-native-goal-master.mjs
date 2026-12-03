import assert from "node:assert/strict";
import { fork } from "node:child_process";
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
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { nativeControl } from "./native-control.mjs";

const { values } = parseArgs({
  options: {
    model: { type: "string", default: "gemini-4-carbon" },
    effort: { type: "string", default: "low" },
  },
});
const temporaryRoot = realpathSync(tmpdir()),
  directory = mkdtempSync(join(temporaryRoot, "agentdeck-native-goal-master-"));
const project = join(directory, "project"),
  data = join(directory, "data");
mkdirSync(project);
const environment = { ...process.env };
delete environment.AGENTDECK_NATIVE_CONFIG_HOME;
const interrupted = new AbortController(),
  stop = () => interrupted.abort(new Error("Native goal acceptance interrupted."));
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const child = fork(resolve("packages/hub-daemon/dist/main.mjs"), ["--data-dir", data], {
  env: environment,
  execArgv: [],
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  windowsHide: true,
});
const exited = once(child, "exit");
child.stderr.resume();
const report = {
  scenario: "antigravity_native_goal_reads_codex_and_parallel_qoder_claude",
  timestamp: new Date().toISOString(),
  checks: [],
  passed: false,
};
let runtime,
  control,
  client,
  conversationId,
  projectId,
  preview,
  originalConfig,
  originalSkill,
  attempted = false,
  restored = false;
const read = (path) => (existsSync(path) ? readFileSync(path) : null);
const same = (one, two) => (one === null ? two === null : two !== null && one.equals(two));
function checked(name, details = {}) {
  report.checks.push({ name, ...details });
  console.log(JSON.stringify({ check: name, ...details }));
}
async function admin(action, input) {
  const timeout = AbortSignal.timeout(45000),
    signal = action === "setup_uninstall" ? timeout : AbortSignal.any([timeout, interrupted.signal]);
  let response;
  try {
    response = await fetch(runtime.url + "/admin/" + action, {
      method: input === undefined ? "GET" : "POST",
      headers: {
        Authorization: "Bearer " + runtime.adminToken,
        "Content-Type": "application/json",
        Connection: "close",
      },
      body: input === undefined ? undefined : JSON.stringify(input),
      signal,
    });
  } catch (error) {
    throw new Error(
      `Goal admin ${action}: ${error.message}; ${error.cause?.code ?? ""} ${error.cause?.message ?? ""}`,
    );
  }
  const result = await response.json();
  assert.ok(response.ok && result.ok !== false, result.message ?? "Native goal request failed.");
  return result;
}
async function wait(taskId) {
  const deadline = Date.now() + 110000;
  while (Date.now() < deadline) {
    const task = (await admin("state")).tasks.find((task) => task.task_id === taskId);
    assert.ok(task);
    if (["succeeded", "failed", "cancelled", "timed_out", "disconnected"].includes(task.status)) {
      assert.equal(task.status, "succeeded", task.error);
      return task;
    }
    await delay(300, undefined, { signal: interrupted.signal });
  }
  throw new Error("The Codex source conversation did not finish before its deadline.");
}
async function cancelGoal() {
  if (!client || !conversationId) return;
  const signal = AbortSignal.timeout(5000);
  await client.request(
    "language-server",
    "CancelCascadeInvocation",
    { cascadeId: conversationId, killBackgroundTasks: true, notifyParent: true },
    signal,
  );
  while (true) {
    const view = await client.request("conversations", "GetConversation", { conversationId }, signal);
    if (view.state?.runState === "RUN_STATE_IDLE") return;
    await delay(50, undefined, { signal });
  }
}
try {
  await new Promise((ready, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Goal acceptance Hub did not start.")), 12000);
    child.stdout.on("data", (bytes) => {
      output += bytes;
      if (output.includes('"type":"ready"')) {
        clearTimeout(timer);
        ready();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("Hub exited during startup: " + code));
    });
  });
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  const master = await admin("open", {
    agentType: "antigravity",
    cwd: project,
    displayName: "Antigravity native goal Master",
  });
  await admin("role", { instanceId: master.instanceId, role: "master" });
  const capabilities = await admin("capabilities", { instanceId: master.instanceId, model: values.model });
  const model = capabilities.models.find((model) => model.id === values.model);
  assert.ok(model);
  assert.ok(model.efforts.includes(values.effort));
  assert.ok(capabilities.executionProfiles.autonomous_goal);
  const codex = await admin("open", {
    agentType: "codex",
    cwd: project,
    displayName: "Codex source discussion",
  });
  const peers = [];
  for (const [type, scope] of [
    ["qoder-cn", "finite boundaries and equal lower/upper bounds"],
    ["claude-code", "NaN and positive/negative infinity in each argument"],
  ]) {
    const peer = await admin("open", { agentType: type, cwd: project, displayName: type + " goal reviewer" });
    const catalog = await admin("capabilities", { instanceId: peer.instanceId });
    const preferred = type === "qoder-cn" ? "DeepSeek-Flash" : "claude-sonnet-5";
    const choice =
      catalog.models.find((model) => model.id === preferred) ??
      catalog.models.find((model) => model.isDefault) ??
      catalog.models[0];
    assert.ok(choice);
    peers.push({
      ...peer,
      model: choice.id,
      effort: choice.efforts.includes("low") ? "low" : choice.defaultEffort,
      scope,
    });
  }
  const marker = "CODEX-" + randomUUID().slice(0, 8).toUpperCase();
  const sourceTask = await admin("send", {
    instance_id: codex.instanceId,
    model: "gpt-6.2-sol",
    effort: "low",
    timeout_seconds: 90,
    prompt: `Use no tools. This is the project decision to be shared with two reviewers: finite clamp inputs must be bounded inclusively, equal bounds return the shared bound, and nonfinite inputs throw TypeError. Repeat this decision and the exact reference ${marker}.`,
  });
  const source = await wait(sourceTask.task_id);
  assert.ok(source.answer.includes(marker));
  checked("real_codex_source_conversation");
  preview = await admin("setup_preview", { target: "antigravity", instanceId: master.instanceId });
  assert.equal(
    preview.installed,
    false,
    "Do not replace an existing AgentDeck installation during acceptance.",
  );
  assert.equal(preview.conflict, null);
  originalConfig = read(preview.configPath);
  originalSkill = read(preview.skillPath);
  assert.equal(originalSkill, null);
  attempted = true;
  const installed = await admin("setup_install", { target: "antigravity", instanceId: master.instanceId });
  assert.equal(installed.runtime?.state, "connected", installed.runtime?.message);
  assert.equal(installed.runtime.toolCount, 9);
  checked("native_antigravity_global_mcp_loaded", { tools: installed.runtime.toolCount });
  control = await nativeControl();
  const signal = AbortSignal.any([AbortSignal.timeout(220000), interrupted.signal]);
  client = await control.AntigravityClient.discover(signal);
  const { response: nativeCatalog } = await client.request(
    "language-server",
    "GetAvailableModels",
    {},
    signal,
  );
  const nativeModel =
    nativeCatalog.models[nativeCatalog.groupedModels?.[model.id] ? `${model.id}-${values.effort}` : model.id]
      ?.model;
  assert.ok(nativeModel);
  projectId = randomUUID();
  await client.request(
    "language-server",
    "CreateProject",
    {
      backend: "BACKEND_TYPE_LOCAL",
      project: {
        id: projectId,
        name: "AgentDeck goal acceptance " + projectId.slice(0, 8),
        projectResources: { resources: [{ folderUri: pathToFileURL(project).href }] },
      },
    },
    signal,
  );
  const created = await client.request(
    "conversations",
    "CreateConversation",
    {
      projectId,
      title: "AgentDeck · Native goal collaboration acceptance",
      tags: ["agent-hub", "acceptance"],
      model: nativeCatalog.groupedModels?.[model.id] ? `${model.id}-${values.effort}` : model.id,
      prompt: [],
    },
    signal,
  );
  conversationId = created.conversation?.id;
  assert.ok(conversationId);
  report.conversationId = conversationId;
  const commands = await control.nativeSlashCommands(client, project, nativeModel, signal, conversationId),
    goal = commands.find((command) => command.info.name === "goal");
  assert.ok(goal);
  const instructions = [
    "Complete this bounded collaboration goal using only the agent_hub MCP tools. Do not use other servers, commands or file tools. Stop once the acceptance board entry is written and provide a final response.",
    "First read this already-open Codex discussion with hub_get_snapshot, detail_level turns. Retrieve the decision and its CODEX reference from the actual conversation; they are deliberately omitted from this instruction.",
    JSON.stringify({ instance_id: codex.instanceId, session_id: source.target_session_id }),
    "Dispatch both of these reviewer tasks in async mode, each in a new tab, BEFORE waiting for any result. Include the retrieved decision and its exact CODEX reference in each prompt; ask for a short test recommendation with the reference and no tools. The assigned scopes are:",
    ...peers.map((peer) =>
      JSON.stringify({
        instance_id: peer.instanceId,
        model: peer.model,
        effort: peer.effort,
        scope: peer.scope,
        target: { strategy: "spawn_tab" },
        edit: false,
        wait_mode: "async",
        timeout_seconds: 90,
      }),
    ),
    "Use hub_wait_tasks with timeout_seconds:25 to collect both actual results. Its maximum wait is 60 seconds; keep waiting on the same task IDs while a task is running. Read both resulting conversations with hub_get_snapshot. Never invent a reviewer reply.",
    "Post the Codex reference, both reviewers' actual recommendations and their session IDs using hub_post_board: channel acceptance, key native-goal-result, title Native goal result. Finally report both results and the reference, then finish this goal.",
  ].join("\n\n");
  const messageId = randomUUID();
  await client.request(
    "language-server",
    "SendUserCascadeMessage",
    {
      cascadeId: conversationId,
      items: control.nativeCommandItems(goal, instructions),
      cascadeConfig: {
        plannerConfig: {
          requestedModel: { model: nativeModel },
          toolConfig: {
            permissionConfig: {
              permissionsV2: true,
              effectivePermissionPreset: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
              effectiveGrants: {
                allow: ["mcp(*)"],
                deny: [
                  "write_file(*)",
                  "command(*)",
                  "read_file(*)",
                  "execute_url(*)",
                  "download_url(*)",
                  "read_url(*)",
                ],
              },
            },
          },
        },
        dynamicWorkspaceUris: [pathToFileURL(project).href],
      },
      blocking: false,
      propagateError: true,
      clientMessageId: messageId,
    },
    signal,
  );
  let idle = 0,
    steps = [],
    answer = "";
  while (true) {
    signal.throwIfAborted();
    const [conversation, trajectory] = await Promise.all([
      client.request("conversations", "GetConversation", { conversationId }, signal),
      client.request("language-server", "GetCascadeTrajectorySteps", { cascadeId: conversationId }, signal),
    ]);
    steps = trajectory.steps ?? [];
    answer = steps.map(control.publicStepText).filter(Boolean).join("\n\n");
    const failure = steps.map(control.turnFailure).find(Boolean);
    if (failure) throw new Error(failure);
    idle = conversation.state?.runState === "RUN_STATE_IDLE" && steps.length ? idle + 1 : 0;
    if (idle >= 2) break;
    await delay(300, undefined, { signal });
  }
  assert.ok(
    steps.some(
      (step) =>
        step.userInput?.clientMessageId === messageId &&
        step.userInput.items?.some((item) => item.item?.slashCommand?.info?.name === "goal"),
    ),
    "The actual native conversation must record /goal as a structured context item.",
  );
  checked("native_goal_context_item_recorded");
  const generated = steps.filter((step) => step.plannerResponse && step.metadata?.generatorModel);
  assert.ok(
    generated.length && generated.every((step) => step.metadata.generatorModel === nativeModel),
    "Every actual native generation must use the requested model/effort variant.",
  );
  assert.ok(
    answer.includes("<!-- GOAL_COMPLETE -->"),
    "The native goal must explicitly finish after writing its result.",
  );
  checked("native_goal_model_and_completion_confirmed");
  const calls = steps
    .map((step, index) => control.nativeToolStep(step, messageId, index))
    .filter((step) => step?.kind === "mcp");
  report.publicMcpCalls = calls.map((step) => ({ tool: step.toolName, status: step.status }));
  const state = await admin("state"),
    tasks = state.tasks.filter((task) => task.caller_instance_id === master.instanceId);
  report.tasks = tasks.map((task) => ({
    status: task.status,
    target: task.target_instance_id,
    sessionId: task.target_session_id,
    error: task.error,
  }));
  assert.equal(tasks.length, 2);
  assert.ok(
    tasks.every((task) => task.status === "succeeded"),
    JSON.stringify(report.tasks),
  );
  assert.deepEqual(
    new Set(tasks.map((task) => task.target_instance_id)),
    new Set(peers.map((peer) => peer.instanceId)),
  );
  assert.ok(
    Math.max(...tasks.map((task) => Date.parse(task.started_at))) <
      Math.min(...tasks.map((task) => Date.parse(task.finished_at))),
    "The real reviewer executions must overlap.",
  );
  for (const task of tasks) {
    assert.ok(task.answer.includes(marker));
    assert.deepEqual(task.call_chain, [master.instanceId, task.target_instance_id]);
    assert.equal(task.depth, 1);
  }
  checked("native_goal_parallel_qoder_and_claude");
  const board = state.board.find(
    (entry) => entry.channel === "acceptance" && entry.key === "native-goal-result",
  );
  assert.ok(board);
  assert.ok(board.content.includes(marker));
  assert.ok(answer.includes(marker));
  for (const task of tasks) assert.ok(board.content.includes(task.target_session_id));
  for (const name of ["hub_get_snapshot", "hub_dispatch", "hub_wait_tasks", "hub_post_board"])
    assert.ok(
      calls.some((call) => call.toolName.includes(name)),
      "The native Master must really call " + name,
    );
  report.answer = answer.slice(-3000);
  report.model = model.id;
  report.effort = values.effort;
  checked("native_goal_reads_codex_and_writes_board");
  await cancelGoal();
  checked("native_goal_cancel_confirms_idle");
  report.passed = true;
} catch (error) {
  report.error = error.message;
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
  if (runtime) {
    try {
      report.tasks = (await admin("state")).tasks.map((task) => ({ status: task.status, error: task.error }));
    } catch (diagnostic) {
      report.diagnosticError = diagnostic.message;
    }
  }
} finally {
  try {
    await cancelGoal();
  } catch (error) {
    report.cancelError = error.message;
    report.passed = false;
    process.exitCode = 1;
  }
  if (attempted && runtime) {
    try {
      await admin("setup_uninstall", { target: "antigravity" });
      restored =
        same(originalConfig, read(preview.configPath)) && same(originalSkill, read(preview.skillPath));
    } catch (error) {
      report.restoreError = error.message;
    }
  }
  control?.close();
  if (child.connected) child.send("shutdown");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 5000);
  await exited;
  clearTimeout(timer);
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  report.restored = !attempted || restored;
  if (!report.restored) {
    report.recoveryDirectory = data;
    report.passed = false;
    process.exitCode = 1;
  }
  const output = resolve("_work/verification");
  mkdirSync(output, { recursive: true });
  const reportFile = join(output, "native-master-antigravity-goal.json");
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, restored: report.restored, reportFile }));
  if (report.restored) {
    const target = realpathSync(directory);
    assert.equal(dirname(target), temporaryRoot);
    assert.ok(target.includes("agentdeck-native-goal-master-"));
    rmSync(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
