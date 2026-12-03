import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    agent: { type: "string", default: "codex" },
    cwd: { type: "string" },
    "native-session": { type: "string" },
  },
});
assert.ok(
  ["codex", "antigravity", "claude-code"].includes(values.agent),
  "Choose codex, antigravity or claude-code for native history acceptance.",
);
const temporaryRoot = realpathSync(tmpdir()),
  directory = mkdtempSync(join(temporaryRoot, "agentdeck-history-live-"));
const data = join(directory, "data");
const child = fork(resolve("packages/hub-daemon/dist/main.mjs"), ["--data-dir", data], {
  execArgv: [],
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  windowsHide: true,
});
const exited = once(child, "exit");
let stderr = "";
child.stderr.on("data", (bytes) => {
  stderr = (stderr + bytes.toString()).slice(-12000);
});
const report = { agent: values.agent, timestamp: new Date().toISOString(), passed: false, checks: [] };
let runtime,
  headers,
  artifactPath,
  artifactDirectory,
  nextId = 1;
async function admin(action, input) {
  let response;
  try {
    response = await fetch(runtime.url + "/admin/" + action, {
      method: input === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer " + runtime.adminToken, "Content-Type": "application/json" },
      body: input === undefined ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(45000),
    });
  } catch (error) {
    throw new Error(`${action}: ${error.message}; ${error.cause?.code ?? ""} ${error.cause?.message ?? ""}`);
  }
  const body = await response.json();
  assert.ok(response.ok && body.ok !== false, JSON.stringify(body));
  return body;
}
async function rpc(method, params) {
  const response = await fetch(runtime.url + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    signal: AbortSignal.timeout(45000),
  });
  if (response.headers.get("mcp-session-id"))
    headers["mcp-session-id"] = response.headers.get("mcp-session-id");
  const result = await response.json();
  assert.ok(response.ok && !result.error, JSON.stringify(result));
  return result.result;
}
async function tool(name, args) {
  const result = await rpc("tools/call", { name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result.structuredContent));
  return result.structuredContent;
}
function check(name, details = {}) {
  report.checks.push({ name, ...details });
  console.log(JSON.stringify({ check: name, ...details }));
}
async function historyReady(id) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const state = await admin("state"),
      sync = state.history[id];
    if (sync?.state === "error") throw new Error(sync.error);
    if (sync?.state === "ready") return state;
    await delay(200);
  }
  throw new Error("Native history indexing did not finish within the acceptance deadline.");
}
async function eventually(read, matches) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = await read();
    if (matches(result)) return result;
    await delay(100);
  }
  throw new Error("The native history change did not appear within the acceptance deadline.");
}
try {
  await new Promise((ready, reject) => {
    const timer = setTimeout(() => reject(new Error("The history verification Hub did not start.")), 12000);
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
      reject(new Error("Hub exited during startup: " + code));
    });
  });
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  const master = await admin("open", {
    agentType: "claude-code",
    cwd: directory,
    displayName: "History reader",
  });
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
    clientInfo: { name: "native-history-acceptance", version: "1.0.0" },
  });
  const started = Date.now();
  const targetCwd = values.cwd ? realpathSync(values.cwd) : directory;
  const target = await admin("open", {
    agentType: values.agent,
    cwd: targetCwd,
    displayName: values.agent + " history",
  });
  let state = await historyReady(target.instanceId);
  check("real_native_catalog", {
    sessions: state.history[target.instanceId].sessions,
    elapsedMs: Date.now() - started,
  });
  assert.ok(state.sessions.some((session) => session.instanceId === target.instanceId));
  const session = values["native-session"]
    ? state.sessions.find(
        (session) =>
          session.instanceId === target.instanceId && session.externalSessionId === values["native-session"],
      )
    : state.sessions.filter((session) => session.instanceId === target.instanceId).at(0);
  assert.ok(session, "The requested native conversation was not indexed.");
  const snapshot = await tool("hub_get_snapshot", {
    instance_id: target.instanceId,
    session_id: session.sessionId,
    detail_level: "turns",
    last_n_turns: 30,
    max_chars: 40000,
  });
  assert.ok(
    snapshot.turns.some((turn) => turn.role === "user") &&
      snapshot.turns.some((turn) => turn.role === "assistant"),
  );
  check("cross_agent_native_transcript", {
    turns: snapshot.turns.length,
    tools: snapshot.turns.reduce((n, turn) => n + turn.toolSteps.length, 0),
  });
  if (values["native-session"] && values.agent !== "claude-code") {
    assert.ok(
      snapshot.rendered_markdown.includes("AGENTDECK_WRITE_OK"),
      "The previously verified native test prompt must survive projection.",
    );
    assert.equal(snapshot.turns.length, 2, "Runtime instruction blocks must not become extra human turns.");
    const step = snapshot.turns.flatMap((turn) => turn.toolSteps).at(0);
    assert.ok(step);
    const raw = await tool("hub_get_snapshot", {
      instance_id: target.instanceId,
      session_id: session.sessionId,
      detail_level: "raw_step",
      step_id: step.stepId,
    });
    assert.ok(raw.output.length);
    check("native_tool_detail");
  }
  if (values.agent === "antigravity" && values["native-session"]) {
    assert.ok(
      session.title.startsWith("AgentDeck ·"),
      "Artifact verification is limited to an owned synthetic native test conversation.",
    );
    assert.match(session.externalSessionId, /^[a-f\d-]{36}$/i);
    artifactDirectory = realpathSync(
      join(
        process.env.AGENTDECK_ANTIGRAVITY_DATA_DIR ?? join(homedir(), ".gemini", "antigravity"),
        "brain",
        session.externalSessionId,
      ),
    );
    artifactPath = join(artifactDirectory, `agentdeck-acceptance-${randomUUID()}.md`);
    const firstMarker = "ADARTIFACT" + randomUUID().replaceAll("-", ""),
      secondMarker = "ADARTIFACT" + randomUUID().replaceAll("-", "");
    writeFileSync(artifactPath, "# Native artifact acceptance\n" + firstMarker, { flag: "wx" });
    const read = async () => {
      const input = {
        instance_id: target.instanceId,
        session_id: session.sessionId,
        detail_level: "turns",
        last_n_turns: 30,
        max_chars: 40000,
      };
      const page = await tool("hub_get_snapshot", input);
      for (const turn of page.turns) {
        let offset = turn.next_step_offset;
        while (offset !== null) {
          const next = (
            await tool("hub_get_snapshot", { ...input, turn_id: turn.turnId, step_offset: offset })
          ).turns[0];
          turn.toolSteps = [
            ...new Map([...turn.toolSteps, ...next.toolSteps].map((step) => [step.stepId, step])).values(),
          ];
          assert.ok(
            next.next_step_offset === null || next.next_step_offset > offset,
            "Tool pagination must advance.",
          );
          offset = next.next_step_offset;
        }
      }
      return page;
    };
    const artifactStep = (page) =>
      page.turns
        .flatMap((turn) => turn.toolSteps)
        .find((step) => step.toolName === "Artifact" && step.target === artifactPath);
    let page = await eventually(read, (page) => Boolean(artifactStep(page)));
    const step = artifactStep(page);
    const raw = () =>
      tool("hub_get_snapshot", {
        instance_id: target.instanceId,
        session_id: session.sessionId,
        detail_level: "raw_step",
        step_id: step.stepId,
      });
    assert.ok((await raw()).output.includes(firstMarker));
    writeFileSync(artifactPath, "# Native artifact acceptance\n" + secondMarker);
    await eventually(
      raw,
      (result) => result.output.includes(secondMarker) && !result.output.includes(firstMarker),
    );
    rmSync(artifactPath);
    artifactPath = undefined;
    await eventually(
      raw,
      (result) => !result.output.includes(firstMarker) && !result.output.includes(secondMarker),
    );
    assert.deepEqual(
      (await tool("hub_search_context", { query: secondMarker, instance_ids: [target.instanceId] })).hits,
      [],
    );
    check("native_artifact_create_update_delete");
    // Artifact removal remains a public history event; use the resulting turn IDs for reopen checks.
    snapshot.turns = (await read()).turns;
  }
  const count = state.sessions.filter((session) => session.instanceId === target.instanceId).length;
  await admin("close", { instanceId: target.instanceId });
  const closed = await rpc("tools/call", {
    name: "hub_get_snapshot",
    arguments: { instance_id: target.instanceId, session_id: session.sessionId },
  });
  assert.equal(closed.structuredContent.code, "AGENT_NOT_OPEN");
  check("closed_native_history_denied");
  await admin("open", { agentType: values.agent, instanceId: target.instanceId, cwd: targetCwd });
  state = await historyReady(target.instanceId);
  assert.equal(state.sessions.filter((session) => session.instanceId === target.instanceId).length, count);
  const again = await tool("hub_get_snapshot", {
    instance_id: target.instanceId,
    session_id: session.sessionId,
    detail_level: "turns",
    last_n_turns: 30,
    max_chars: 40000,
  });
  assert.deepEqual(
    again.turns.map((turn) => turn.turnId),
    snapshot.turns.map((turn) => turn.turnId),
  );
  check("reopen_without_duplicate_history");
  report.passed = true;
} catch (error) {
  report.error = error.message;
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
} finally {
  if (artifactPath) {
    assert.equal(dirname(resolve(artifactPath)), artifactDirectory);
    assert.match(artifactPath, /agentdeck-acceptance-[a-f\d-]+\.md$/i);
    rmSync(artifactPath, { force: true });
  }
  if (headers?.["mcp-session-id"] && runtime)
    await fetch(runtime.url + "/mcp", { method: "DELETE", headers }).catch(() => {});
  if (child.connected) child.send("shutdown");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 5000);
  const [exitCode, exitSignal] = await exited;
  clearTimeout(timer);
  report.hubExitCode = exitCode;
  report.hubExitSignal = exitSignal;
  if (!report.passed && stderr)
    report.diagnostic = stderr
      .replace(/Bearer\s+[A-Za-z0-9_\-.]+/g, "Bearer [redacted]")
      .replaceAll(runtime?.adminToken ?? "NEVER_MATCH_EMPTY", "[redacted]");
  const output = resolve("_work", "verification");
  mkdirSync(output, { recursive: true });
  const reportFile = join(output, `native-history-${values.agent}.json`);
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, reportFile }));
  const target = realpathSync(directory);
  assert.equal(dirname(target), temporaryRoot);
  assert.ok(target.includes("agentdeck-history-live-"));
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
