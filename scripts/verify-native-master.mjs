import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { nativeControl } from "./native-control.mjs";

const { values } = parseArgs({
  options: {
    agent: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    peer: { type: "string", multiple: true },
  },
});
assert.equal(
  values.agent,
  "codex",
  "This scenario currently verifies --agent codex through its native app-server and installed global MCP.",
);
const peerTypes = values.peer ?? ["antigravity", "claude-code"];
assert.ok(
  peerTypes.length &&
    new Set(peerTypes).size === peerTypes.length &&
    peerTypes.every((type) => ["antigravity", "claude-code"].includes(type)),
  "Choose distinct --peer antigravity and/or --peer claude-code reviewers.",
);
const suffix =
  peerTypes.includes("antigravity") && peerTypes.includes("claude-code") ? "" : "-" + peerTypes.join("-");
const artifacts = resolve("_work/verification/native-master-codex" + suffix);
const temporaryRoot = realpathSync(tmpdir()),
  directory = mkdtempSync(join(temporaryRoot, "agentdeck-native-master-"));
const project = join(directory, "project"),
  data = join(directory, "data");
mkdirSync(project);
const source = [
  "export function clamp(value, lower, upper) {",
  "  if (![value, lower, upper].every(Number.isFinite)) throw new TypeError('finite numbers required');",
  "  if (lower > upper) throw new RangeError('lower must not exceed upper');",
  "  return Math.min(upper, Math.max(lower, value));",
  "}",
  "",
].join("\n");
writeFileSync(join(project, "clamp.mjs"), source);
const environment = { ...process.env };
delete environment.AGENTDECK_NATIVE_CONFIG_HOME;
const interrupted = new AbortController();
const stop = () => interrupted.abort(new Error("The native Master verification was interrupted."));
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
  scenario: "codex_native_master_reads_conclusions_then_opencode_tests",
  reviewers: peerTypes,
  timestamp: new Date().toISOString(),
  checks: [],
  passed: false,
};
let runtime,
  preview,
  originalConfig,
  originalSkill,
  attempted = false,
  restored = false,
  control,
  rpc;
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
      `Native admin ${action}: ${error.message}; ${error.cause?.code ?? ""} ${error.cause?.message ?? ""}`,
    );
  }
  const result = await response.json();
  assert.ok(
    response.ok && result.ok !== false,
    result.message ?? "Native Master verification request failed.",
  );
  return result;
}
async function wait(taskId) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const task = (await admin("state")).tasks.find((task) => task.task_id === taskId);
    assert.ok(task, "The submitted task must remain visible.");
    if (["succeeded", "failed", "cancelled", "timed_out", "disconnected"].includes(task.status)) {
      assert.equal(task.status, "succeeded", task.error);
      return task;
    }
    await delay(300, undefined, { signal: interrupted.signal });
  }
  throw new Error("The native peer did not finish within its verification deadline.");
}
function runTests(expectedSuccess) {
  let output;
  try {
    output = execFileSync(process.execPath, ["--test", "clamp.test.mjs"], {
      cwd: project,
      windowsHide: true,
      encoding: "utf8",
      timeout: 15000,
      stdio: "pipe",
    });
  } catch (error) {
    if (expectedSuccess)
      throw new Error(
        "Generated tests did not pass against the original implementation: " +
          String(error.stdout ?? error.message).slice(-2400),
      );
    assert.equal(
      error.signal,
      null,
      "Mutation tests must fail with an assertion, rather than time out or crash.",
    );
    assert.equal(error.status, 1);
    const output = String(error.stdout);
    // A directly invoked mutation may throw RangeError/TypeError before assert.equal runs.
    // Require a real test failure; syntax/import errors and timeouts are not mutation detections.
    assert.ok(
      /failureType: 'testCodeFailure'/.test(output) &&
        /ERR_ASSERTION|name: '(?:AssertionError|RangeError|TypeError)'/.test(output),
      "Mutation verification must reach an assertion or the mutated function's runtime error.",
    );
    return output;
  }
  assert.ok(expectedSuccess, "The generated tests failed to detect an intentionally broken implementation.");
  assert.match(output, /# tests [1-9]\d*/);
  return output;
}
try {
  await new Promise((ready, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("The native Master Hub did not start.")), 12000);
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
    agentType: "codex",
    cwd: project,
    displayName: "Codex native Master",
  });
  await admin("role", { instanceId: master.instanceId, role: "master" });
  const masterCapabilities = await admin("capabilities", {
    instanceId: master.instanceId,
    model: values.model,
  });
  const masterModel = values.model
    ? masterCapabilities.models.find((model) => model.id === values.model)
    : (masterCapabilities.models.find((model) => model.isDefault) ?? masterCapabilities.models[0]);
  assert.ok(masterModel, "The requested native Codex model must be available.");
  const effort = values.effort ?? masterModel.defaultEffort;
  assert.ok(!effort || masterModel.efforts.includes(effort));
  const peers = [];
  for (const [type, model, scope] of [
    [
      "antigravity",
      "gemini-4-carbon",
      "Finite values below, at, inside and above both bounds; negative bounds and equal lower/upper bounds.",
    ],
    [
      "claude-code",
      "claude-sonnet-5",
      "NaN, Infinity and -Infinity in each of the three argument positions must throw TypeError; reversed finite bounds must throw RangeError. Also review finite boundaries, including equal bounds, and state the required finite-value behavior.",
    ],
  ].filter(([type]) => peerTypes.includes(type))) {
    const peer = await admin("open", {
      agentType: type,
      cwd: project,
      displayName: type + " test recommendations",
    });
    const marker = type.toUpperCase() + "-" + randomUUID().slice(0, 8).toUpperCase();
    const task = await admin("send", {
      instance_id: peer.instanceId,
      model,
      effort: "low",
      timeout_seconds: 90,
      prompt: [
        "Review this function and propose concise unit test cases for your assigned scope. Do not use tools or write files.",
        source,
        "Your scope: " + scope,
        "Start your conclusions with this exact review identifier: " + marker,
      ].join("\n\n"),
    });
    peers.push({ ...peer, taskId: task.task_id, marker });
  }
  const conclusions = await Promise.all(peers.map((peer) => wait(peer.taskId)));
  for (let index = 0; index < peers.length; index++) {
    assert.ok(conclusions[index].answer.includes(peers[index].marker));
    peers[index].sessionId = conclusions[index].target_session_id;
  }
  checked("real_reviewer_conclusions", { agents: peers.map((peer) => peer.agentType) });
  const worker = await admin("open", {
    agentType: "opencode",
    cwd: project,
    displayName: "OpenCode test implementation",
  });
  const workerCapabilities = await admin("capabilities", { instanceId: worker.instanceId });
  const workerModel =
    workerCapabilities.models.find((model) => model.id === "opencode/deepseek-v4.1-flash-free") ??
    workerCapabilities.models.find((model) => model.isDefault) ??
    workerCapabilities.models[0];
  assert.ok(workerModel);
  const workerEffort = workerModel.efforts.includes("low") ? "low" : workerModel.defaultEffort;
  preview = await admin("setup_preview", { target: "codex", instanceId: master.instanceId });
  assert.equal(
    preview.installed,
    false,
    "Do not replace an existing AgentDeck native installation during acceptance.",
  );
  assert.equal(preview.conflict, null);
  originalConfig = read(preview.configPath);
  originalSkill = read(preview.skillPath);
  assert.equal(originalSkill, null);
  attempted = true;
  await admin("setup_install", { target: "codex", instanceId: master.instanceId });
  const require = createRequire(resolve("packages/hub-daemon/package.json"));
  const definitions =
    require("smol-toml").parse(originalConfig?.toString("utf8").replace(/^\uFEFF/, "") ?? "").mcp_servers ??
    {};
  const others = Object.keys(definitions).filter((name) => name !== "agent_hub");
  assert.ok(others.every((name) => /^[A-Za-z0-9_-]+$/.test(name)));
  const args = others.flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]);
  const executable = (await admin("installations")).adapters.find(
    (adapter) => adapter.agentType === "codex",
  ).executablePath;
  control = await nativeControl();
  rpc = new control.JsonRpcProcess(executable, [...args, "app-server", "--stdio"], project, environment);
  const signal = AbortSignal.any([AbortSignal.timeout(200000), interrupted.signal]),
    completed = Promise.withResolvers();
  void completed.promise.catch(() => {});
  let finished,
    failure,
    answer = "";
  const calls = new Map(),
    commands = new Map();
  rpc.on("failure", (error) => completed.reject(error));
  rpc.on("request", (request) =>
    rpc.respond(
      request.id,
      request.method.endsWith("/requestApproval") ? { decision: "decline" } : undefined,
      request.method.endsWith("/requestApproval")
        ? undefined
        : { code: -32601, message: "No interactive native actions are needed by this acceptance scenario." },
    ),
  );
  rpc.on("notification", (message) => {
    const params = message.params ?? {},
      item = params.item;
    if (message.method === "item/agentMessage/delta") answer += params.delta;
    if (item?.type === "mcpToolCall" && item.server === "agent_hub")
      calls.set(item.id, { tool: item.tool, status: item.status, arguments: item.arguments });
    if (item?.type === "commandExecution")
      commands.set(item.id, {
        command: item.command,
        status: item.status,
        exitCode: item.exitCode,
        testCount: Number(item.aggregatedOutput?.match(/(?:#|ℹ)\s+tests\s+(\d+)/)?.[1] ?? 0),
      });
    if (message.method === "turn/completed") completed.resolve(params.turn);
  });
  completed.promise.then(
    (value) => {
      finished = value;
    },
    (error) => {
      failure = error;
    },
  );
  await rpc.request(
    "initialize",
    { clientInfo: { name: "agentdeck-native-master-acceptance", version: "0.1.0" }, capabilities: {} },
    signal,
  );
  rpc.notify("initialized", {});
  const native = await rpc.request(
    "thread/start",
    {
      cwd: project,
      model: masterModel.id,
      approvalPolicy: "never",
      sandbox: "read-only",
      config: { features: { multi_agent: false } },
    },
    signal,
  );
  const prompt = [
    "Use the installed agent_hub MCP to coordinate this project. Do not edit files yourself or call other servers. You may use your native command tool solely to run the generated tests as specified below.",
    "Read the conclusions in the already-open reviewer conversations below with hub_get_snapshot. Their review identifiers and recommendations are in the conversations; retrieve them yourself.",
    ...peers.map((peer) => JSON.stringify({ instance_id: peer.instanceId, session_id: peer.sessionId })),
    "Use hub_dispatch exactly once to ask this OpenCode instance to create clamp.test.mjs using node:test and node:assert/strict according to ALL reviewers' recommendations. It must leave clamp.mjs unchanged. OpenCode's bounded edit permission allows file tools; it does not grant a terminal. Do not ask it to execute commands or try to unlock more tools by resubmitting. Use a new tab and edit:true; the acceptance operator will approve that specific write request.",
    JSON.stringify({
      instance_id: worker.instanceId,
      model: workerModel.id,
      effort: workerEffort,
      target: { strategy: "spawn_tab" },
      edit: true,
      wait_mode: "async",
      timeout_seconds: 120,
    }),
    "Use hub_wait_tasks to collect the real result; keep waiting while approval or execution is pending. Read the resulting OpenCode conversation to verify its report. Then run the tests yourself with your native command tool in this project's read-only sandbox: " +
      JSON.stringify(process.execPath) +
      " --test clamp.test.mjs. Observe the real exit status and test totals. Do not substitute assumed success for a tool result. If test corrections are needed, use follow_up in the original OpenCode session.",
    "Post every review identifier and the observed test outcome with hub_post_board to channel acceptance, key native-test-result, title Native test result. Finally report the result and every identifier.",
  ].join("\n\n");
  await rpc.request(
    "turn/start",
    {
      threadId: native.thread.id,
      model: masterModel.id,
      effort,
      cwd: project,
      approvalPolicy: "never",
      input: [{ type: "text", text: prompt, text_elements: [] }],
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    },
    signal,
  );
  const approved = new Set();
  while (!finished && !failure) {
    signal.throwIfAborted();
    const state = await admin("state");
    for (const task of state.tasks.filter((task) => task.status === "waiting_approval")) {
      assert.equal(task.caller_instance_id, master.instanceId);
      assert.equal(task.target_instance_id, worker.instanceId);
      assert.equal(task.cwd, project);
      assert.equal(task.edit_requested, true);
      if (!approved.has(task.task_id)) {
        assert.ok(
          approved.size < 3,
          "The bounded scenario permits at most three approved implementation turns.",
        );
        approved.add(task.task_id);
        await admin("approve", { taskId: task.task_id, decision: "once" });
        checked("specific_native_master_write_approved");
      }
    }
    await delay(300, undefined, { signal });
  }
  if (failure) throw failure;
  assert.equal(finished.status, "completed", finished.error?.message);
  report.nativeModel = masterModel.id;
  report.effort = effort;
  report.publicMcpCalls = [...calls.values()].map((call) => ({ tool: call.tool, status: call.status }));
  report.nativeCommands = [...commands.values()];
  report.answer = answer.slice(-2400);
  const state = await admin("state"),
    tasks = state.tasks.filter((task) => task.caller_instance_id === master.instanceId);
  report.tasks = tasks.map((task) => ({
    status: task.status,
    sessionId: task.target_session_id,
    error: task.error,
  }));
  assert.ok(
    tasks.length >= 1 && tasks.length <= 3 && tasks.some((task) => task.status === "succeeded"),
    "The native Master must collect a successful bounded implementation task.",
  );
  for (const task of tasks) {
    assert.ok(["succeeded", "cancelled"].includes(task.status), task.error);
    assert.equal(task.target_instance_id, worker.instanceId);
    assert.deepEqual(task.call_chain, [master.instanceId, worker.instanceId]);
    assert.equal(task.depth, 1);
    assert.equal(
      task.target_session_id,
      tasks[0].target_session_id,
      "Corrections must resume the original worker conversation.",
    );
  }
  assert.ok(approved.size >= 1);
  assert.ok(
    report.nativeCommands.some(
      (command) =>
        command.command?.includes("--test") &&
        command.command.includes("clamp.test.mjs") &&
        command.exitCode === 0 &&
        command.testCount > 0,
    ),
    "The native Master must actually run and verify the generated tests.",
  );
  for (const peer of peers)
    assert.ok(
      [...calls.values()].some(
        (call) =>
          call.tool === "hub_get_snapshot" &&
          call.arguments?.instance_id === peer.instanceId &&
          call.arguments?.session_id === peer.sessionId,
      ),
    );
  const board = state.board.find(
    (entry) => entry.channel === "acceptance" && entry.key === "native-test-result",
  );
  assert.ok(board);
  for (const peer of peers) {
    assert.ok(answer.includes(peer.marker));
    assert.ok(board.content.includes(peer.marker));
  }
  assert.ok((await admin("setup_preview", { target: "codex", instanceId: master.instanceId })).verifiedAt);
  checked("native_codex_master_read_dispatch_wait_and_board", {
    delegatedTasks: tasks.length,
    tools: report.publicMcpCalls.length,
  });
  assert.equal(
    readFileSync(join(project, "clamp.mjs"), "utf8"),
    source,
    "Only the test file may be changed.",
  );
  assert.ok(existsSync(join(project, "clamp.test.mjs")));
  runTests(true);
  checked("generated_tests_pass");
  const mutations = [
    [
      "missing_finite_validation",
      source.replace(
        "  if (![value, lower, upper].every(Number.isFinite)) throw new TypeError('finite numbers required');\n",
        "",
      ),
    ],
    [
      "missing_reversed_bounds_validation",
      source.replace("  if (lower > upper) throw new RangeError('lower must not exceed upper');\n", ""),
    ],
    [
      "below_lower_bound",
      source.replace("Math.min(upper, Math.max(lower, value))", "Math.min(upper, value)"),
    ],
    [
      "above_upper_bound",
      source.replace("Math.min(upper, Math.max(lower, value))", "Math.max(lower, value)"),
    ],
    ["equal_bounds_rejected", source.replace("lower > upper", "lower >= upper")],
  ];
  try {
    for (const [name, mutation] of mutations) {
      assert.notEqual(mutation, source);
      writeFileSync(join(project, "clamp.mjs"), mutation);
      runTests(false);
      checked("mutation_detected", { mutation: name });
    }
  } finally {
    writeFileSync(join(project, "clamp.mjs"), source);
  }
  report.passed = true;
} catch (error) {
  report.error = error.message;
  if (runtime) {
    try {
      const state = await admin("state");
      report.incompleteTasks = state.tasks
        .filter((task) => task.status !== "succeeded")
        .map((task) => ({
          taskId: task.task_id,
          agent: state.agents.find((agent) => agent.instanceId === task.target_instance_id)?.agentType,
          status: task.status,
          error: task.error,
        }));
    } catch (diagnostic) {
      report.diagnosticError = diagnostic.message;
    }
  }
  console.error(JSON.stringify({ error: error.message, incompleteTasks: report.incompleteTasks }));
  process.exitCode = 1;
} finally {
  try {
    await rpc?.close();
  } catch (error) {
    report.shutdownError = error.message;
  }
  try {
    control?.close();
  } catch (error) {
    report.helperCleanupError = error.message;
  }
  if (attempted && runtime) {
    try {
      await admin("setup_uninstall", { target: "codex" });
      restored =
        same(originalConfig, read(preview.configPath)) && same(originalSkill, read(preview.skillPath));
    } catch (error) {
      report.restoreError = error.message;
    }
  }
  if (child.connected) child.send("shutdown");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 5000);
  await exited;
  clearTimeout(timer);
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  try {
    if (existsSync(join(project, "clamp.test.mjs"))) {
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(join(artifacts, "clamp.mjs"), source);
      writeFileSync(join(artifacts, "clamp.test.mjs"), readFileSync(join(project, "clamp.test.mjs")));
      report.artifacts = artifacts;
    }
  } catch (error) {
    report.artifactError = error.message;
    report.passed = false;
    process.exitCode = 1;
  }
  report.restored = !attempted || restored;
  if (!report.restored) {
    report.recoveryDirectory = data;
    report.passed = false;
    process.exitCode = 1;
  }
  const output = resolve("_work/verification");
  mkdirSync(output, { recursive: true });
  const reportFile = join(output, "native-master-codex" + suffix + ".json");
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, restored: report.restored, reportFile }));
  if (report.restored) {
    const target = realpathSync(directory);
    assert.equal(dirname(target), temporaryRoot);
    assert.ok(target.includes("agentdeck-native-master-"));
    rmSync(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
