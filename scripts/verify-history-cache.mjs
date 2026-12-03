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
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

// Read-only acceptance against this account's real Codex JSONL. No model calls.
const output = resolve("_work/verification");
mkdirSync(output, { recursive: true });
const reportFile = join(output, "native-history-cache-codex.json");
const resume = process.argv.includes("--resume"),
  previous = resume ? JSON.parse(readFileSync(reportFile, "utf8")) : undefined;
const directory = previous ? realpathSync(previous.directory) : mkdtempSync(join(output, "history-cache-")),
  data = join(directory, "data");
assert.equal(dirname(realpathSync(directory)), realpathSync(output));
assert.ok(basename(directory).startsWith("history-cache-"));
const report = previous ?? {
  timestamp: new Date().toISOString(),
  directory,
  modelRequests: 0,
  stages: {},
  checks: [],
};
report.passed = false;
delete report.error;
delete report.shutdownError;
if (resume) report.resumedAt = new Date().toISOString();
let running;
function save() {
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
}
async function launch() {
  const child = fork(resolve("packages/hub-daemon/dist/main.mjs"), ["--data-dir", data], {
    execArgv: ["--expose-gc"],
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const exited = once(child, "exit");
  child.stdout.resume();
  child.stderr.resume();
  const active = { child, exited };
  running = active;
  const deadline = Date.now() + 20000;
  while (!existsSync(join(data, "runtime.json")) && Date.now() < deadline) {
    assert.equal(child.exitCode, null);
    await delay(100);
  }
  const runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  assert.equal(runtime.pid, child.pid);
  active.admin = async (action, input) => {
    const response = await fetch(runtime.url + "/admin/" + action, {
      method: input === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer " + runtime.adminToken, "Content-Type": "application/json" },
      body: input === undefined ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(45000),
    });
    const value = await response.json();
    assert.ok(response.ok && value.ok !== false, value.message);
    return value;
  };
  active.diagnostics = () =>
    new Promise((resolveDiagnostic, reject) => {
      const id = randomUUID(),
        cleanup = () => {
          clearTimeout(timer);
          child.off("message", receive);
        };
      const receive = (value) => {
        if (value?.type === "diagnostics" && value.id === id) {
          cleanup();
          resolveDiagnostic(value);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Hub diagnostics timed out."));
      }, 10000);
      child.on("message", receive);
      child.send({ type: "diagnostics", id });
    });
  active.stop = async () => {
    if (child.connected) child.send("shutdown");
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill();
    }, 10000);
    const [code, signal] = await exited;
    clearTimeout(timer);
    assert.equal(code, 0, `Hub shutdown failed: ${signal}`);
    if (running === active) running = undefined;
  };
  return active;
}
async function index(active, name, instanceId) {
  console.log(JSON.stringify({ stage: name, state: "starting" }));
  const memoryBefore = (await active.diagnostics()).memory;
  const started = performance.now(),
    target = await active.admin("open", {
      agentType: "codex",
      cwd: directory,
      instanceId,
      displayName: "History cache acceptance",
    });
  const deadline = Date.now() + 600000;
  let state,
    lastProgress = 0;
  while (Date.now() < deadline) {
    state = await active.admin("state");
    const sync = state.history[target.instanceId];
    assert.notEqual(sync?.state, "error", sync?.error);
    if (sync?.state === "ready") break;
    if (Date.now() - lastProgress > 15000) {
      lastProgress = Date.now();
      console.log(
        JSON.stringify({
          stage: name,
          state: "indexing",
          elapsedMs: Math.round(performance.now() - started),
          projectedSessions: state.sessions.filter((session) => session.instanceId === target.instanceId)
            .length,
        }),
      );
    }
    await delay(250);
  }
  assert.equal(state.history[target.instanceId].state, "ready");
  const diagnostic = await active.diagnostics(),
    metrics = diagnostic.history.codex;
  const stage = {
    elapsedMs: Math.round(performance.now() - started),
    sessions: state.history[target.instanceId].sessions,
    metrics,
    memoryBefore,
    memory: diagnostic.memory,
    heapDeltaBytes: diagnostic.memory.heapUsed - memoryBefore.heapUsed,
    maxRssKiB: diagnostic.resource.maxRSS,
  };
  report.stages[name] = stage;
  save();
  console.log(JSON.stringify({ stage: name, ...stage }));
  return { target, state, stage };
}
try {
  let active, instanceId, sessionId, originalIds;
  const readSample = (active) =>
    active.admin("snapshot", {
      instance_id: instanceId,
      session_id: sessionId,
      detail_level: "turns",
      last_n_turns: 30,
    });
  if (resume) {
    assert.ok(report.stages.first_import && report.stages.same_process_reopen);
    // Read the owned fixture while its Hub is stopped; never write its SQLite here.
    const db = new DatabaseSync(join(data, "hub.sqlite"), { readOnly: true });
    try {
      const instances = db.prepare("SELECT instance_id FROM agent_instances WHERE agent_type='codex'").all();
      assert.equal(instances.length, 1);
      instanceId = instances[0].instance_id;
      sessionId = db
        .prepare("SELECT session_id FROM sessions WHERE instance_id=? ORDER BY updated_at LIMIT 1")
        .get(instanceId).session_id;
      originalIds = db
        .prepare("SELECT turn_id FROM turns WHERE session_id=? ORDER BY turn_index DESC LIMIT 30")
        .all(sessionId)
        .reverse()
        .map((turn) => turn.turn_id);
    } finally {
      db.close();
    }
    report.stages.same_process_reopen.newBodyBytesRead =
      report.stages.same_process_reopen.metrics.bodyBytesRead -
      report.stages.first_import.metrics.bodyBytesRead;
  } else {
    active = await launch();
    const first = await index(active, "first_import");
    instanceId = first.target.instanceId;
    assert.ok(first.stage.sessions > 0 && first.stage.metrics.bodyBytesRead > 0);
    assert.equal(first.stage.metrics.loadedBodies, 0);
    const sessions = first.state.sessions
      .filter((session) => session.instanceId === instanceId)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    assert.ok(sessions[0]);
    sessionId = sessions[0].sessionId;
    originalIds = (await readSample(active)).turns.map((turn) => turn.turnId);
    const before = (await active.diagnostics()).history.codex;
    await active.admin("close", { instanceId });
    const reopened = await index(active, "same_process_reopen", instanceId);
    report.stages.same_process_reopen.newBodyBytesRead =
      reopened.stage.metrics.bodyBytesRead - before.bodyBytesRead;
    assert.deepEqual(
      (await readSample(active)).turns.map((turn) => turn.turnId),
      originalIds,
    );
    await active.stop();
  }
  active = await launch();
  const restarted = await index(active, "hub_restart", instanceId);
  assert.deepEqual(
    (await readSample(active)).turns.map((turn) => turn.turnId),
    originalIds,
  );
  assert.equal(restarted.stage.metrics.loadedBodies, 0);
  // Active desktop conversations may append during the benchmark. Allow tails,
  // while rejecting another full scan of the original multi-session dataset.
  assert.ok(
    restarted.stage.metrics.bodyBytesRead <
      Math.max(1024 * 1024, report.stages.first_import.metrics.bodyBytesRead / 20),
  );
  assert.ok(restarted.stage.metrics.cacheHits >= Math.max(1, restarted.stage.sessions - 5));
  assert.ok(
    report.stages.same_process_reopen.newBodyBytesRead <
      Math.max(1024 * 1024, report.stages.first_import.metrics.bodyBytesRead / 20),
  );
  report.checks = [
    "same_process_reopen_and_hub_restart_skip_unchanged_native_bodies",
    "stable_public_turn_ids",
    "no_parsed_bodies_retained_after_commit",
    "restart_raw_body_reads_below_budget",
  ];
  await active.stop();
  report.databaseBytes = statSync(join(data, "hub.sqlite")).size;
  report.passed = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  if (running)
    try {
      await running.stop();
    } catch (error) {
      report.shutdownError = error.message;
      process.exitCode = 1;
    }
  save();
  console.log(JSON.stringify({ passed: report.passed, reportFile, error: report.error }));
}
