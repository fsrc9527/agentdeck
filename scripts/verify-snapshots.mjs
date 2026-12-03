import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";

// Synthetic history; exercises the real Hub, SQLite and MCP transport without model requests.
const output = resolve("_work/verification");
mkdirSync(output, { recursive: true });
const directory = mkdtempSync(join(output, "snapshot-performance-")),
  data = join(directory, "data"),
  seed = join(directory, "seed.mjs");
mkdirSync(data);
await build({
  stdin: {
    contents: `export { Store } from ${JSON.stringify(resolve("packages/hub-daemon/src/db/store.ts"))};`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: seed,
});
const { Store } = await import(pathToFileURL(seed).href),
  store = new Store(join(data, "hub.sqlite"));
for (const id of ["mock:performance-master", "mock:performance-worker"])
  store.run(
    `INSERT INTO agent_instances(instance_id,agent_type,display_name,is_open,hub_role,workspace_cwd,auth_token_hash,updated_at,sort_order)
  VALUES(?,'mock',?,0,'off',?,'offline-fixture',?,0)`,
    id,
    id,
    directory,
    new Date().toISOString(),
  );
const session = store.createSession(
  "mock:performance-worker",
  "130 rounds of long history",
  directory,
  "manual",
  null,
  false,
);
let latestTurn,
  rawStep,
  expectedRaw,
  sourceBytes = 0;
const normalOutput = "public tool output with ordinary words\n".repeat(1800);
const fixtureStarted = performance.now();
store.transaction(() => {
  for (let round = 0; round < 130; round++) {
    store.addTurn(session.sessionId, "user", `QUESTION-${round}: 检查公开记录`, "human");
    latestTurn = store.addTurn(
      session.sessionId,
      "assistant",
      `ANSWER-${round}: 公开结论\n` + "正文🙂测试\n".repeat(300),
      "human",
    );
    store.updateTurn(latestTurn, `ANSWER-${round}: 公开结论\n` + "正文🙂测试\n".repeat(300), "succeeded");
    for (let index = 0; index < 3; index++) {
      const stepId = `benchmark-${round}-${index}`,
        text = normalOutput + `END-${round}-${index}`;
      sourceBytes += Buffer.byteLength(text);
      store.putStep(latestTurn, {
        stepId,
        toolName: "FixtureRead",
        kind: "read",
        status: "ok",
        target: `file-${round}-${index}.txt`,
        outputFull: text,
      });
    }
  }
  expectedRaw = "LONG-OUTPUT-BEGIN\n" + "raw public data\n".repeat(140000) + "LONG-OUTPUT-END";
  rawStep = "benchmark-large-output";
  sourceBytes += Buffer.byteLength(expectedRaw);
  store.putStep(latestTurn, {
    stepId: rawStep,
    toolName: "LargeFixtureRead",
    kind: "read",
    status: "ok",
    outputFull: expectedRaw,
  });
  store.run(
    "UPDATE agent_instances SET active_session_id=? WHERE instance_id='mock:performance-worker'",
    session.sessionId,
  );
});
store.close();
const report = {
  timestamp: new Date().toISOString(),
  fixture: {
    rounds: 130,
    messages: 260,
    tools: 391,
    sourceBytes,
    preparationMs: Math.round(performance.now() - fixtureStarted),
  },
  checks: [],
  timings: {},
  passed: false,
};
const child = fork(resolve("packages/hub-daemon/dist/main.mjs"), ["--data-dir", data, "--mock"], {
  execArgv: ["--expose-gc"],
  env: { ...process.env, AGENTDECK_MOCK_DELAY_MS: "1" },
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});
const exited = once(child, "exit");
child.stdout.resume();
child.stderr.resume();
let runtime,
  headers,
  nextId = 1,
  lastWireBytes = 0;
async function admin(action, input) {
  const response = await fetch(runtime.url + "/admin/" + action, {
    method: input === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + runtime.adminToken, "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(30000),
  });
  const result = await response.json();
  assert.ok(response.ok && result.ok !== false, result.message);
  return result;
}
async function rpc(method, params) {
  const response = await fetch(runtime.url + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    signal: AbortSignal.timeout(30000),
  });
  if (response.headers.get("mcp-session-id"))
    headers["mcp-session-id"] = response.headers.get("mcp-session-id");
  const wire = await response.text();
  lastWireBytes = Buffer.byteLength(wire);
  const body = JSON.parse(wire);
  assert.ok(response.ok && !body.error, JSON.stringify(body.error));
  return body.result;
}
async function snapshot(args) {
  const result = await rpc("tools/call", {
    name: "hub_get_snapshot",
    arguments: { instance_id: "mock:performance-worker", ...args },
  });
  assert.ok(!result.isError, JSON.stringify(result.structuredContent));
  return result.structuredContent;
}
async function measure(name, read, threshold) {
  const times = [],
    sizes = [],
    wireSizes = [];
  await read();
  for (let index = 0; index < 30; index++) {
    const start = performance.now(),
      result = await read();
    times.push(performance.now() - start);
    sizes.push(Buffer.byteLength(JSON.stringify(result)));
    wireSizes.push(lastWireBytes);
  }
  times.sort((a, b) => a - b);
  const stats = {
    samples: times.length,
    p50Ms: +times[14].toFixed(2),
    p95Ms: +times[28].toFixed(2),
    maxStructuredBytes: Math.max(...sizes),
    maxWireBytes: Math.max(...wireSizes),
  };
  report.timings[name] = stats;
  assert.ok(stats.p95Ms < threshold, `${name} p95 exceeded ${threshold}ms`);
  return stats;
}
function hubMemory() {
  return new Promise((resolve, reject) => {
    const id = randomUUID(),
      cleanup = () => {
        clearTimeout(timer);
        child.off("message", receive);
      };
    const receive = (message) => {
      if (message?.type === "diagnostics" && message.id === id) {
        cleanup();
        assert.equal(message.pid, runtime.pid);
        resolve({ ...message.memory, maxRssKiB: message.resource.maxRSS });
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Hub diagnostics did not respond."));
    }, 5000);
    child.on("message", receive);
    child.send({ type: "diagnostics", id });
  });
}
try {
  const deadline = Date.now() + 20000;
  while (!existsSync(join(data, "runtime.json")) && Date.now() < deadline) {
    assert.equal(child.exitCode, null);
    await delay(100);
  }
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  for (const id of ["mock:performance-master", "mock:performance-worker"])
    await admin("open", { agentType: "mock", instanceId: id, cwd: directory });
  await admin("role", { instanceId: "mock:performance-master", role: "master" });
  const credentials = await admin("credentials", { instanceId: "mock:performance-master" });
  headers = {
    Authorization: "Bearer " + credentials.token,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "snapshot-performance", version: "1.0.0" },
  });
  const memory = async () => {
    if (global.gc) global.gc();
    const response = await fetch(runtime.url + "/health");
    await response.arrayBuffer();
    return process.memoryUsage();
  };
  const before = await memory();
  report.hubMemory = { before: await hubMemory() };
  await measure("L0_overview", () => snapshot({}), 100);
  report.hubMemory.afterL0 = await hubMemory();
  await measure("L1_recent_turns", () => snapshot({ detail_level: "turns", max_chars: 12000 }), 150);
  report.hubMemory.afterL1 = await hubMemory();
  await measure(
    "L2_raw_step",
    () => snapshot({ detail_level: "raw_step", step_id: rawStep, max_chars: 40000 }),
    1000,
  );
  report.hubMemory.afterL2 = await hubMemory();
  await measure(
    "FTS_dense_query",
    async () => {
      const result = await rpc("tools/call", {
        name: "hub_search_context",
        arguments: { query: "public", instance_ids: ["mock:performance-worker"], limit: 10 },
      });
      assert.ok(!result.isError);
      assert.equal(result.structuredContent.hits.length, 10);
      assert.ok(result.structuredContent.hits.every((hit) => hit.snippet.length < 1000));
      return result.structuredContent;
    },
    1000,
  );
  report.hubMemory.afterSearch = await hubMemory();
  report.checks.push("bounded_excerpts_from_dense_search_matches");
  const after = await memory();
  report.clientMemoryDeltaBytes = { heapUsed: after.heapUsed - before.heapUsed, rss: after.rss - before.rss };
  const seen = [];
  let cursor;
  do {
    const page = await snapshot({
      detail_level: "turns",
      last_n_turns: 13,
      before_turn_index: cursor,
      max_chars: 40000,
    });
    seen.unshift(...page.turns);
    cursor = page.next_before_turn_index ?? undefined;
  } while (cursor);
  assert.equal(seen.length, 260);
  assert.equal(new Set(seen.map((turn) => turn.turnId)).size, 260);
  assert.deepEqual(
    seen.map((turn) => turn.index),
    Array.from({ length: 260 }, (_, index) => index + 1),
  );
  report.checks.push("all_130_rounds_paged_without_gaps_or_duplicates");
  let text = "",
    offset = 0;
  do {
    const page = await snapshot({
      detail_level: "raw_step",
      step_id: rawStep,
      output_offset: offset,
      max_chars: 40000,
    });
    text += page.output;
    offset = page.next_output_offset;
  } while (offset !== null);
  assert.equal(text, expectedRaw);
  report.checks.push("complete_large_raw_output_reconstructed");
  const overview = await snapshot({});
  assert.ok(!JSON.stringify(overview).includes("LONG-OUTPUT-BEGIN"));
  report.checks.push("overview_omits_raw_output");
  await admin("close", { instanceId: "mock:performance-worker" });
  const closed = await rpc("tools/call", {
    name: "hub_get_snapshot",
    arguments: { instance_id: "mock:performance-worker" },
  });
  assert.equal(closed.structuredContent.code, "AGENT_NOT_OPEN");
  report.checks.push("closed_instance_access_denied");
  report.passed = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  if (headers?.["mcp-session-id"])
    await fetch(runtime.url + "/mcp", { method: "DELETE", headers }).catch(() => {});
  if (child.connected) child.send("shutdown");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 5000);
  await exited;
  clearTimeout(timer);
  report.fixture.databaseBytes = statSync(join(data, "hub.sqlite")).size;
  const reportFile = join(output, "snapshot-performance.json");
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({ passed: report.passed, reportFile, timings: report.timings, error: report.error }),
  );
}
