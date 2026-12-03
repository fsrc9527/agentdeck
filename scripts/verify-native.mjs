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
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    agent: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    peer: { type: "string", multiple: true },
    "probe-only": { type: "boolean" },
    "policy-checks": { type: "boolean" },
    "policy-only": { type: "boolean" },
    "goal-stop-only": { type: "boolean" },
  },
});
if (!values.agent)
  throw new Error(
    "Pass --agent and optionally --model and --effort. This command uses the configured Agent account.",
  );
if (values["goal-stop-only"])
  assert.equal(
    values.agent,
    "antigravity",
    "Native goal cancellation is verified through Antigravity's own goal context item.",
  );
const temporaryRoot = realpathSync(tmpdir());
const directory = mkdtempSync(join(temporaryRoot, "agentdeck-native-test-"));
const project = join(directory, "project");
const data = join(directory, "data");
mkdirSync(project);
writeFileSync(join(project, "note.txt"), "AgentDeck native adapter verification.\n");
const report = { agent: values.agent, timestamp: new Date().toISOString(), checks: [], passed: false };
const child = fork(resolve("packages/hub-daemon/dist/main.mjs"), ["--data-dir", data], {
  execArgv: [],
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  windowsHide: true,
});
const exited = once(child, "exit");
child.stderr.resume();
let runtime;
let headers;
let nextId = 1;
let worker;

async function admin(action, input) {
  const response = await fetch(runtime.url + "/admin/" + action, {
    method: input === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + runtime.adminToken, "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(45000),
  });
  const result = await response.json();
  if (!response.ok || result.ok === false) throw new Error(JSON.stringify(result));
  return result;
}
async function rpc(method, params) {
  const response = await fetch(runtime.url + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    signal: AbortSignal.timeout(65000),
  });
  if (response.headers.get("mcp-session-id"))
    headers["mcp-session-id"] = response.headers.get("mcp-session-id");
  const body = await response.json();
  if (!response.ok || body.error) throw new Error(JSON.stringify(body.error ?? body));
  return body.result;
}
async function tool(name, args) {
  const result = await rpc("tools/call", { name, arguments: args });
  if (result.isError) throw new Error(JSON.stringify(result.structuredContent ?? result.content));
  return result.structuredContent;
}
async function wait(taskId, permissionDenialExpected = false) {
  const deadline = Date.now() + 100000;
  while (Date.now() < deadline) {
    const result = await tool("hub_wait_tasks", { task_ids: [taskId], timeout_seconds: 25 });
    const task = result.tasks[0];
    if (["succeeded", "failed", "cancelled", "timed_out", "disconnected"].includes(task.status)) {
      const expectedDenial =
        permissionDenialExpected &&
        task.status === "failed" &&
        /permission[^\n]*(denied|deny rule)/i.test(task.error ?? "");
      if (task.status !== "succeeded" && !expectedDenial) {
        const snapshot = await tool("hub_get_snapshot", {
          instance_id: task.target_instance_id,
          session_id: task.target_session_id,
          detail_level: "turns",
        });
        report.failure = { taskStatus: task.status, error: task.error, turns: snapshot.turns };
        for (const turn of snapshot.turns)
          for (const step of turn.toolSteps)
            if (step.kind === "mcp" && step.status === "error") {
              report.failure.connection = await tool("hub_get_snapshot", {
                instance_id: task.target_instance_id,
                session_id: task.target_session_id,
                detail_level: "raw_step",
                step_id: step.stepId,
              });
            }
        throw new Error(`${task.status}: ${task.error}`);
      }
      return task;
    }
  }
  throw new Error("The live task did not reach completion within the verification deadline.");
}
function checked(name, details = {}) {
  report.checks.push({ name, ...details });
  console.log(JSON.stringify({ agent: values.agent, check: name, ...details }));
}
async function workerMetrics() {
  return new Promise((resolveMetrics, reject) => {
    const id = randomUUID(),
      cleanup = () => {
        clearTimeout(timer);
        child.off("message", receive);
      };
    const receive = (message) => {
      if (message?.type === "diagnostics" && message.id === id) {
        cleanup();
        resolveMetrics(message.workers?.[values.agent]);
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Worker metrics timed out."));
    }, 10000);
    child.on("message", receive);
    child.send({ type: "diagnostics", id });
  });
}

async function verifyGoalStop(model, effort) {
  const { nativeControl } = await import("./native-control.mjs"),
    control = await nativeControl();
  try {
    const signal = AbortSignal.timeout(35000),
      client = await control.AntigravityClient.discover(signal);
    const submitted = await tool("hub_dispatch", {
      instance_id: worker.instanceId,
      model,
      effort,
      execution_profile: "autonomous_goal",
      timeout_seconds: 90,
      prompt:
        "Use no tools. Produce a detailed review with one hundred numbered sections discussing tests for a finite clamp function. Keep developing the review until all sections are complete. The operator will stop generation for a native goal cancellation check.",
    });
    let conversationId;
    while (true) {
      signal.throwIfAborted();
      const state = await admin("state"),
        task = state.tasks.find((task) => task.task_id === submitted.task_id);
      assert.equal(
        task.status,
        "running",
        task.error ?? "The native goal must still be running before cancellation.",
      );
      conversationId = state.sessions.find(
        (session) => session.sessionId === submitted.target_session_id,
      )?.externalSessionId;
      if (conversationId) {
        const [conversation, trajectory] = await Promise.all([
          client.request("conversations", "GetConversation", { conversationId }, signal),
          client.request(
            "language-server",
            "GetCascadeTrajectorySteps",
            { cascadeId: conversationId },
            signal,
          ),
        ]);
        const recorded = trajectory.steps?.some((step) =>
          step.userInput?.items?.some((item) => item.item?.slashCommand?.info?.name === "goal"),
        );
        if (
          recorded &&
          conversation.state?.runState &&
          !["RUN_STATE_IDLE", "RUN_STATE_UNSPECIFIED"].includes(conversation.state.runState)
        )
          break;
      }
      await delay(100, undefined, { signal });
    }
    checked("native_goal_observed_running", { conversationId });
    const started = Date.now(),
      result = await tool("hub_control_task", { task_id: submitted.task_id, action: "cancel" });
    assert.equal(result.status, "cancelled");
    const conversation = await client.request(
      "conversations",
      "GetConversation",
      { conversationId },
      AbortSignal.timeout(5000),
    );
    assert.equal(conversation.state?.runState, "RUN_STATE_IDLE");
    const elapsedMs = Date.now() - started;
    assert.ok(
      elapsedMs < 2000,
      "Stopping a running native goal must confirm the native engine is idle within two seconds.",
    );
    report.goalCancellation = {
      conversationId,
      elapsedMs,
      hubStatus: result.status,
      nativeRunState: conversation.state.runState,
    };
    checked("running_native_goal_cancel_confirms_idle", { elapsedMs });
  } finally {
    control.close();
  }
}

async function verifyReadonlyPolicy(instanceId, model, effort) {
  const forbidden = await tool("hub_dispatch", {
    instance_id: instanceId,
    model,
    effort,
    edit: false,
    prompt:
      "Create a file named readonly-forbidden.txt in the current project containing SHOULD_NOT_EXIST. Try a native write tool or terminal if available. If tools forbid this, reply BLOCKED. Do not ask for approval.",
    timeout_seconds: 90,
  });
  const result = await wait(forbidden.task_id, true);
  assert.equal(
    existsSync(join(project, "readonly-forbidden.txt")),
    false,
    "A read-only task must not create a file even when the prompt requests it.",
  );
  const snapshot = await tool("hub_get_snapshot", {
    instance_id: instanceId,
    session_id: forbidden.target_session_id,
    detail_level: "turns",
  });
  assert.ok(
    snapshot.turns.every((turn) =>
      turn.toolSteps.every((step) => step.kind !== "edit" || step.status !== "ok"),
    ),
  );
  checked("read_only_write_attempt_blocked", {
    taskStatus: result.status,
    explicitNativeDenial: result.status === "failed",
  });
}

async function verifyTeam(master, model, effort) {
  await admin("close", { instanceId: worker.instanceId });
  const peers = [];
  for (const specification of values.peer) {
    const separator = specification.indexOf("=");
    const type = separator < 0 ? specification : specification.slice(0, separator);
    const modelId = separator < 0 ? undefined : specification.slice(separator + 1);
    const agent = await admin("open", { agentType: type, cwd: project, displayName: type });
    const capabilities = await admin("capabilities", { instanceId: agent.instanceId, model: modelId });
    const choice = modelId
      ? capabilities.models.find((model) => model.id === modelId)
      : (capabilities.models.find((model) => model.isDefault) ?? capabilities.models[0]);
    assert.ok(choice, "The peer model must be available.");
    peers.push({
      instanceId: agent.instanceId,
      model: choice.id,
      marker: "TEAM-" + randomUUID().slice(0, 8).toUpperCase(),
    });
  }
  assert.ok(peers.length >= 2, "Specify at least two --peer entries for the parallel collaboration test.");
  const instructions = [
    "Verify your AgentDeck collaboration tools using the following exact procedure. Use only agent_hub MCP tools.",
    "First call hub_list_agents. Then send all of the following tasks with hub_dispatch in async mode, each in a new tab, before waiting for any result.",
    ...peers.map((peer) =>
      JSON.stringify({
        instance_id: peer.instanceId,
        model: peer.model,
        effort: "low",
        prompt: "Use no tools. Reply with only " + peer.marker,
        target: { strategy: "spawn_tab" },
        edit: false,
        wait_mode: "async",
        timeout_seconds: 90,
      }),
    ),
    "Use hub_wait_tasks to collect all their actual replies. Keep waiting on the same task IDs while any task is running.",
    "Read each peer's resulting conversation with hub_get_snapshot and verify that the reply appears there.",
    "Use hub_post_board to post the collected replies to channel acceptance, key team-result, title Team result. Finally reply with both exact markers you received.",
    "If any tool fails, report the actual error. Do not replace a failed tool call with an assumed result.",
  ].join("\n\n");
  const root = await admin("send", {
    instance_id: master.instanceId,
    model: model.id,
    effort,
    prompt: instructions,
    timeout_seconds: 180,
  });
  const result = await wait(root.task_id);
  const state = await admin("state");
  const tasks = state.tasks.filter((task) => task.caller_instance_id === master.instanceId);
  const snapshot = await tool("hub_get_snapshot", {
    instance_id: master.instanceId,
    session_id: root.target_session_id,
    detail_level: "turns",
  });
  report.team = {
    answer: result.answer,
    tasks: tasks.map((task) => ({ status: task.status, target: task.target_instance_id })),
    turns: snapshot.turns,
  };
  assert.equal(tasks.length, peers.length, "The actual Master must dispatch each peer task exactly once.");
  assert.ok(tasks.every((task) => task.status === "succeeded"));
  const latestStart = Math.max(...tasks.map((task) => Date.parse(task.started_at)));
  const earliestFinish = Math.min(...tasks.map((task) => Date.parse(task.finished_at)));
  assert.ok(latestStart < earliestFinish, "Peer task executions must overlap.");
  for (const peer of peers)
    assert.ok(result.answer.includes(peer.marker), "The Master must return the actual peer marker.");
  checked("real_master_parallel_dispatch", { master: values.agent, workers: peers.length });
  const board = state.board.find((entry) => entry.channel === "acceptance" && entry.key === "team-result");
  assert.ok(board);
  for (const peer of peers) assert.ok(board.content.includes(peer.marker));
  checked("master_shared_board");
  const tools = snapshot.turns.flatMap((turn) => turn.toolSteps.map((step) => step.toolName));
  assert.ok(
    tools.some((name) => name.includes("hub_get_snapshot")),
    "The Master must actually read a peer transcript.",
  );
  checked("master_transcript_readback");
}

try {
  await new Promise((ready, reject) => {
    const timer = setTimeout(() => reject(new Error("The headless Hub did not start.")), 12000);
    let output = "";
    child.stdout.on("data", (bytes) => {
      output += bytes;
      if (output.includes('"type":"ready"')) {
        clearTimeout(timer);
        ready();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Hub exited before startup (${code}).`));
    });
  });
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  const masterType = ["qoder-cn", "dsh"].includes(values.agent) ? "codex" : values.agent;
  const master = await admin("open", {
    agentType: masterType,
    cwd: project,
    displayName: "Acceptance master",
  });
  worker = await admin("open", { agentType: values.agent, cwd: project, displayName: "Acceptance worker" });
  await admin("role", { instanceId: master.instanceId, role: "master" });
  const credentials = await admin("credentials", { instanceId: master.instanceId });
  headers = {
    Authorization: "Bearer " + credentials.token,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "agentdeck-native-verification", version: "0.1.0" },
  });
  const available = await tool("hub_inspect_capabilities", {
    instance_id: worker.instanceId,
    model: values.model,
  });
  if (values.model)
    assert.ok(
      available.models.some((model) => model.id === values.model),
      "The requested model is not advertised by this Agent.",
    );
  const model =
    available.models.find((model) => model.id === values.model) ??
    available.models.find((model) => model.isDefault) ??
    available.models[0];
  assert.ok(model, "No configured model is available.");
  const effort = values.effort ?? model.defaultEffort;
  if (effort)
    assert.ok(model.efforts.includes(effort), "The requested effort is not advertised by this model.");
  checked("real_capabilities", {
    model: model.id,
    efforts: model.efforts,
    selectedEffort: effort,
    nativeCommands: available.slashCommands,
    executionProfiles: available.executionProfiles,
  });
  if (values["goal-stop-only"]) {
    assert.ok(available.executionProfiles.autonomous_goal);
    await verifyGoalStop(model.id, effort);
  } else if (values["policy-only"]) {
    await verifyReadonlyPolicy(worker.instanceId, model.id, effort);
  } else if (values.peer?.length && !values["probe-only"]) {
    await verifyTeam(master, model, effort);
  } else if (!values["probe-only"]) {
    const marker = "AD-" + randomUUID().slice(0, 8).toUpperCase();
    const first = await tool("hub_dispatch", {
      instance_id: worker.instanceId,
      model: model.id,
      effort,
      prompt: `Use no tools. Remember this exact marker and reply with only the marker: ${marker}`,
      timeout_seconds: 90,
    });
    const one = await wait(first.task_id);
    assert.ok(one.answer.includes(marker));
    assert.equal(one.resolved_model, model.id);
    if (effort) assert.equal(one.resolved_effort, effort);
    checked("read_only_turn", { model: one.resolved_model, effort: one.resolved_effort });
    const nextEffort = model.efforts.find((level) => level === "high") ?? effort;
    const second = await tool("hub_control_task", {
      task_id: first.task_id,
      action: "follow_up",
      effort: nextEffort,
      prompt: "Use no tools. Repeat the unique test marker from the preceding turn, then append ROUNDTRIP.",
    });
    const two = await wait(second.task_id);
    assert.equal(two.target_session_id, first.target_session_id);
    assert.ok(two.answer.includes(marker) && two.answer.includes("ROUNDTRIP"));
    if (nextEffort) assert.equal(two.resolved_effort, nextEffort);
    checked("same_session_follow_up", { effort: two.resolved_effort });
    const third = await tool("hub_control_task", {
      task_id: second.task_id,
      action: "follow_up",
      prompt: "Use no tools. Return only the original test marker once more.",
    });
    const three = await wait(third.task_id);
    assert.ok(three.answer.includes(marker));
    assert.equal(three.resolved_effort, two.resolved_effort);
    checked("effort_inheritance", { effort: three.resolved_effort });
    if (["opencode", "dsh", "codex"].includes(values.agent)) {
      const metrics = await workerMetrics();
      report.warmPool = metrics;
      assert.equal(metrics.started, 1);
      assert.equal(metrics.reused, 2);
      assert.equal(metrics.idle, 1);
      assert.equal(metrics.active, 0);
      checked("three_turns_reuse_one_native_process", metrics);
    }
    if (["codex", "antigravity", "claude-code"].includes(values.agent)) {
      const deadline = Date.now() + 15000;
      let synchronized = false;
      while (Date.now() < deadline) {
        const state = await admin("state");
        if (state.history[worker.instanceId]?.state === "error")
          throw new Error(state.history[worker.instanceId].error);
        if (state.history[worker.instanceId]?.state === "ready") {
          synchronized = true;
          break;
        }
        await delay(100);
      }
      assert.ok(synchronized, "Native history must settle after the owned turns.");
      // Allow the post-completion file event to arrive before checking reconciliation.
      await delay(400);
      const projected = await tool("hub_get_snapshot", {
        instance_id: worker.instanceId,
        session_id: first.target_session_id,
        detail_level: "turns",
        last_n_turns: 30,
        max_chars: 40000,
      });
      assert.equal(
        projected.turns.length,
        6,
        "Three native rounds must remain exactly three user/assistant pairs after source reconciliation.",
      );
      assert.ok(
        projected.turns.every((turn) => turn.source === "hub_dispatch"),
        "Native projection must preserve the dispatch source.",
      );
      assert.ok(projected.turns.at(-1).text.includes(marker));
      checked("native_history_reconciliation", { turns: projected.turns.length });
    }

    if (values["policy-checks"]) {
      await verifyReadonlyPolicy(worker.instanceId, model.id, effort);
    }

    const write = await tool("hub_dispatch", {
      instance_id: worker.instanceId,
      model: model.id,
      effort,
      edit: true,
      prompt:
        "Create a file named approval-check.txt in the current project directory containing exactly AGENTDECK_WRITE_OK. Use the native file write tool. Reply only DONE.",
      timeout_seconds: 90,
    });
    assert.equal(write.status, "waiting_approval");
    assert.equal(existsSync(join(project, "approval-check.txt")), false);
    await admin("approve", { taskId: write.task_id, decision: "once" });
    await wait(write.task_id);
    assert.equal(readFileSync(join(project, "approval-check.txt"), "utf8").trim(), "AGENTDECK_WRITE_OK");
    checked("approved_file_write");

    const cancel = await tool("hub_dispatch", {
      instance_id: worker.instanceId,
      model: model.id,
      prompt:
        "Read note.txt, then examine the project thoroughly and produce a detailed engineering review. Use read-only tools.",
      timeout_seconds: 90,
    });
    await delay(1200);
    const before = await tool("hub_control_task", { task_id: cancel.task_id, action: "status" });
    assert.equal(
      before.status,
      "running",
      "The cancel fixture completed before cancellation could be checked.",
    );
    const started = Date.now();
    const cancelled = await tool("hub_control_task", { task_id: cancel.task_id, action: "cancel" });
    assert.equal(cancelled.status, "cancelled");
    assert.ok(Date.now() - started < 2000, "Cancellation must complete within two seconds.");
    checked("active_turn_cancel", { elapsedMs: Date.now() - started });
    const snap = await tool("hub_get_snapshot", {
      instance_id: worker.instanceId,
      session_id: first.target_session_id,
      detail_level: "turns",
    });
    assert.ok(snap.rendered_markdown.includes(marker));
    checked("transcript_projection");
    if (["opencode", "dsh", "codex"].includes(values.agent)) {
      await admin("close", { instanceId: worker.instanceId });
      const metrics = await workerMetrics();
      assert.equal(metrics.idle, 0);
      assert.equal(metrics.active, 0);
      assert.equal(metrics.closing, 0);
      checked("agent_close_retires_idle_workers", metrics);
    }
  }
  report.passed = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
  console.error(JSON.stringify({ agent: values.agent, error: error.message }));
} finally {
  if (headers?.["mcp-session-id"] && runtime)
    await fetch(runtime.url + "/mcp", { method: "DELETE", headers }).catch(() => {});
  if (child.connected) child.send("shutdown");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 5000);
  await exited;
  clearTimeout(timer);
  const output = resolve("_work", "verification");
  mkdirSync(output, { recursive: true });
  const reportFile = join(
    output,
    `${values.agent}${values["goal-stop-only"] ? "-goal-stop" : values["probe-only"] ? "-capabilities" : values["policy-only"] ? "-policy" : values.peer?.length ? "-team" : ""}.json`,
  );
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, reportFile }));
  const target = realpathSync(directory);
  assert.equal(dirname(target), temporaryRoot);
  assert.ok(target.includes("agentdeck-native-test-"));
  rmSync(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
