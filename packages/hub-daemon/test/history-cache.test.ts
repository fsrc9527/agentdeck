import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AdapterRegistry,
  MockAdapter,
  type AgentAdapter,
  type HistoryEvent,
  type HistoryScope,
  type NativeHistoryCache,
} from "@agentdeck/adapters";
import { CodexHistory, sourceRevision } from "@agentdeck/adapters/history";
import { Hub } from "../src/hub.js";
import { Store } from "../src/db/store.js";

const root = await realpath(tmpdir()),
  directories: string[] = [],
  live = new Set<Hub>();
afterEach(async () => {
  for (const hub of live) await hub.dispose();
  live.clear();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    expect(dirname(await realpath(directory))).toBe(root);
    await rm(directory, { recursive: true, force: true });
  }
});
class Adapter implements AgentAdapter {
  readonly agentType = "durable-history";
  readonly source: CodexHistory;
  constructor(home: string) {
    this.source = new CodexHistory(home);
  }
  async detectInstallation() {
    return { installed: true };
  }
  async discoverCapabilities() {
    return { ...(await new MockAdapter().discoverCapabilities()), agentType: this.agentType };
  }
  async startTurn(): Promise<never> {
    throw new Error("This fixture must not send model requests.");
  }
  async cancelTurn() {}
  listSessions(instanceId: string) {
    return this.source.listSessions(instanceId);
  }
  readSessionTurns(instanceId: string, id: string) {
    return this.source.readSessionTurns(instanceId, id);
  }
  readNativeHistory(instanceId: string, id: string) {
    return this.source.readNativeHistory(instanceId, id);
  }
  configureHistoryCache(cache: NativeHistoryCache) {
    this.source.configureHistoryCache(cache);
  }
  watchExternalChanges(instanceId: string, callback: (event: HistoryEvent) => void) {
    return this.source.watch(instanceId, callback);
  }
  async dispose() {
    await this.source.dispose();
  }
}
const at = "2026-12-01T10:00:00.000Z";
const record = (type: string, payload: unknown) => JSON.stringify({ type, timestamp: at, payload }) + "\n";
const message = (role: string, id: string, text: string) =>
  record("response_item", {
    type: "message",
    role,
    id,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }],
  });
function round(id: string, output?: string) {
  return (
    record("event_msg", { type: "task_started", turn_id: id }) +
    record("turn_context", { turn_id: id, model: "mock/fast", effort: "high" }) +
    message("user", id + "-user", "QUESTION " + id) +
    record("response_item", { type: "reasoning", summary: [{ text: "REASONING_PRIVATE" }] }) +
    (output
      ? record("response_item", {
          type: "function_call",
          call_id: id + "-tool",
          name: "Read",
          arguments: '{"path":"note.txt"}',
        }) + record("response_item", { type: "function_call_output", call_id: id + "-tool", output })
      : "") +
    message("assistant", id + "-assistant", "ANSWER " + id) +
    record("event_msg", { type: "task_complete", turn_id: id })
  );
}
async function fixture() {
  const directory = await mkdtemp(join(root, "agentdeck-durable-history-"));
  directories.push(directory);
  const home = join(directory, "native"),
    day = join(home, "sessions", "2026", "12", "01"),
    id = randomUUID();
  await mkdir(day, { recursive: true });
  const file = join(day, `rollout-2026-12-01T10-00-00-${id}.jsonl`),
    db = join(directory, "hub.sqlite");
  const header = record("session_meta", {
    id,
    cwd: directory,
    timestamp: at,
    base_instructions: { text: "SYSTEM_PRIVATE" },
  });
  const output = "PUBLIC_TOOL_VALUE\n".repeat(60000) + "sk-ThisIsASecretForTheCache123456";
  await writeFile(file, header + round("first", output));
  return { directory, home, file, id, db, header, output };
}
async function start(f: Awaited<ReturnType<typeof fixture>>, instanceId?: string) {
  const adapter = new Adapter(f.home),
    store = new Store(f.db);
  store.recover();
  const hub = new Hub(store, new AdapterRegistry([adapter]));
  live.add(hub);
  const target = await hub.open({ agentType: adapter.agentType, instanceId, cwd: f.directory });
  await ready(hub, target.instanceId);
  return { hub, adapter, target, session: hub.store.sessions(target.instanceId)[0]! };
}
async function ready(hub: Hub, id: string) {
  await expect.poll(() => hub.state().history[id]?.state, { timeout: 10000 }).toBe("ready");
}
async function stop(hub: Hub) {
  await hub.dispose();
  live.delete(hub);
}

describe("Durable native history", () => {
  it("reuses committed projections across a Hub restart, keeps only redacted public state and reads appended bytes", async () => {
    const f = await fixture(),
      first = await start(f),
      ids = first.hub.store.turns(first.session.sessionId).map((turn) => turn.turnId);
    const row = first.hub.store.get("SELECT payload FROM native_history_files")!,
      body = gunzipSync(row.payload).toString("utf8");
    expect(row.payload.length).toBeLessThan(20000);
    expect(body).not.toContain("PRIVATE");
    expect(body).not.toContain("ThisIsASecret");
    expect(body).not.toContain(f.output);
    expect(body).toContain("outputRef");
    expect(first.adapter.source.metrics().loadedBodies).toBe(0);
    await stop(first.hub);
    const second = await start(f, first.target.instanceId);
    expect(second.adapter.source.metrics()).toMatchObject({
      bodyBytesRead: 0,
      headerBytesRead: 0,
      fullParses: 0,
      loadedBodies: 0,
    });
    expect(second.adapter.source.metrics().cacheHits).toBeGreaterThan(0);
    expect(second.hub.store.turns(second.session.sessionId).map((turn) => turn.turnId)).toEqual(ids);
    const appended = round("second");
    await appendFile(f.file, appended);
    await expect
      .poll(() => second.hub.store.turns(second.session.sessionId).length, { timeout: 10000 })
      .toBe(4);
    await ready(second.hub, second.target.instanceId);
    expect(second.adapter.source.metrics().bodyBytesRead).toBe(Buffer.byteLength(appended));
    expect(second.adapter.source.metrics().checkpointRestores).toBeGreaterThan(0);
    const beforeTitle = second.adapter.source.metrics().bodyBytesRead;
    await appendFile(
      join(f.home, "session_index.jsonl"),
      JSON.stringify({ id: f.id, thread_name: "Renamed native conversation", updated_at: at }) + "\n",
    );
    await expect
      .poll(() => second.hub.store.session(second.session.sessionId)?.title, { timeout: 10000 })
      .toBe("Renamed native conversation");
    expect(second.adapter.source.metrics().bodyBytesRead).toBe(beforeTitle);
  });

  it("copies cached output and its search index into a second instance without rereading native bodies", async () => {
    const f = await fixture(),
      first = await start(f),
      before = first.adapter.source.metrics().bodyBytesRead;
    const other = await first.hub.open({ agentType: first.adapter.agentType, cwd: f.directory });
    await ready(first.hub, other.instanceId);
    expect(first.adapter.source.metrics().bodyBytesRead).toBe(before);
    const imported = first.hub.store.sessions(other.instanceId)[0]!,
      source = first.hub.store.turns(first.session.sessionId),
      copy = first.hub.store.turns(imported.sessionId);
    expect(copy.map((turn) => turn.text)).toEqual(source.map((turn) => turn.text));
    expect(copy[1]!.toolSteps[0]!.outputFull).toBe(source[1]!.toolSteps[0]!.outputFull);
    expect(copy[1]!.toolSteps[0]!.outputFull).toContain("[REDACTED]");
    expect(copy[1]!.toolSteps[0]!.stepId).not.toBe(source[1]!.toolSteps[0]!.stepId);
    const searchStarted = performance.now(),
      hits = first.hub.store.search("PUBLIC_TOOL_VALUE", [other.instanceId], 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.snippet).toContain("[PUBLIC_TOOL_VALUE]");
    expect(hits[0]!.snippet.length).toBeLessThan(1000);
    expect(performance.now() - searchStarted).toBeLessThan(1500);
  });

  it("restores old call IDs for late tool results and removes stale external turns after a native rewrite", async () => {
    const f = await fixture(),
      first = await start(f),
      sessionId = first.session.sessionId,
      firstTurnId = first.hub.store.turns(sessionId)[1]!.turnId;
    await appendFile(
      f.file,
      round("second") +
        record("response_item", {
          type: "function_call_output",
          call_id: "first-tool",
          output: "LATE_RESULT",
        }),
    );
    await expect
      .poll(() => first.hub.store.turns(sessionId, undefined, 20)[1]?.toolSteps[0]?.outputFull, {
        timeout: 10000,
      })
      .toBe("LATE_RESULT");
    await ready(first.hub, first.target.instanceId);
    expect(first.hub.store.turns(sessionId, undefined, 20)[1]!.turnId).toBe(firstTurnId);
    const originalBytes = first.adapter.source.metrics().bodyBytesRead;
    await writeFile(f.file, f.header + round("replacement"));
    await expect
      .poll(() => first.hub.store.turns(sessionId, undefined, 20).map((turn) => turn.text), {
        timeout: 10000,
      })
      .toEqual(["QUESTION replacement", "ANSWER replacement"]);
    expect(first.adapter.source.metrics().bodyBytesRead).toBeGreaterThan(originalBytes);
    expect(first.hub.store.search("LATE_RESULT", [first.target.instanceId], 10)).toEqual([]);
  });

  it("rebuilds safely after an interrupted import leaves old checkpoint references stale", async () => {
    const f = await fixture(),
      first = await start(f),
      step = first.hub.store.turns(first.session.sessionId)[1]!.toolSteps[0]!;
    first.hub.store.putStep(first.hub.store.turns(first.session.sessionId)[1]!.turnId, {
      ...step,
      outputFull: "PARTIAL_IMPORT_WRONG_VALUE",
    });
    await stop(first.hub);
    await appendFile(f.file, round("after-interruption"));
    const recovered = await start(f, first.target.instanceId);
    expect(recovered.adapter.source.metrics().fullParses).toBe(1);
    const turns = recovered.hub.store.turns(recovered.session.sessionId);
    expect(turns).toHaveLength(4);
    expect(turns[1]!.toolSteps[0]!.outputFull).toContain("PUBLIC_TOOL_VALUE");
    expect(turns[1]!.toolSteps[0]!.outputFull).not.toContain("PARTIAL_IMPORT");
  });

  it("does not commit a partial import and repairs its saved rows after restarting", async () => {
    const f = await fixture();
    await appendFile(f.file, Array.from({ length: 24 }, (_, index) => round(`bulk-${index}`)).join(""));
    const adapter = new Adapter(f.home),
      store = new Store(f.db),
      hub = new Hub(store, new AdapterRegistry([adapter]));
    live.add(hub);
    const original = store.importHistory.bind(store);
    let imports = 0;
    vi.spyOn(store, "importHistory").mockImplementation(async (...args) => {
      if (++imports === 2) throw new Error("SIMULATED_IMPORT_INTERRUPTION");
      return original(...args);
    });
    const target = await hub.open({ agentType: adapter.agentType, cwd: f.directory });
    await expect.poll(() => hub.state().history[target.instanceId]?.state, { timeout: 10000 }).toBe("error");
    expect(store.get("SELECT COUNT(*) AS n FROM native_history_receipts")!.n).toBe(0);
    const saved = store.sessions(target.instanceId)[0]!,
      previous = store.turns(saved.sessionId, undefined, 100).map((turn) => turn.turnId);
    expect(previous).toHaveLength(20);
    await stop(hub);
    const recovered = await start(f, target.instanceId),
      turns = recovered.hub.store.turns(saved.sessionId, undefined, 100);
    expect(turns).toHaveLength(50);
    expect(new Set(turns.map((turn) => turn.turnId)).size).toBe(50);
    expect(turns.slice(0, 20).map((turn) => turn.turnId)).toEqual(previous);
    expect(recovered.hub.store.get("SELECT COUNT(*) AS n FROM native_history_receipts")!.n).toBe(1);
  });

  it("replays a pending UTF-8 line after restart without persisting its raw fragments", async () => {
    const f = await fixture(),
      next = Buffer.from(message("user", "split-user", "跨进程中文续问"));
    const split = next.indexOf(Buffer.from("中")) + 1;
    await appendFile(
      f.file,
      Buffer.concat([
        Buffer.from(record("event_msg", { type: "task_started", turn_id: "split" })),
        next.subarray(0, split),
      ]),
    );
    const first = await start(f),
      body = gunzipSync(first.hub.store.get("SELECT payload FROM native_history_files")!.payload).toString(
        "utf8",
      );
    expect(body).not.toContain("跨进程");
    await stop(first.hub);
    const second = await start(f, first.target.instanceId);
    expect(second.adapter.source.metrics().bodyBytesRead).toBe(0);
    await appendFile(
      f.file,
      Buffer.concat([
        next.subarray(split),
        Buffer.from(
          message("assistant", "split-assistant", "完整回复") +
            record("event_msg", { type: "task_complete", turn_id: "split" }),
        ),
      ]),
    );
    await expect
      .poll(() => second.hub.store.turns(second.session.sessionId).map((turn) => turn.text), {
        timeout: 10000,
      })
      .toEqual(["QUESTION first", "ANSWER first", "跨进程中文续问", "完整回复"]);
    expect(second.adapter.source.metrics().bodyBytesRead).toBeLessThan(2000);
  });

  it("captures each read before import and prevents a late acknowledgement from replacing a newer checkpoint", async () => {
    const f = await fixture(),
      first = await start(f),
      source = first.adapter.source;
    first.hub.history.stop(first.target.instanceId);
    const other = await first.hub.registry.open({ agentType: first.adapter.agentType, cwd: f.directory });
    const stopFirst = source.watch(first.target.instanceId, () => {}),
      stopOther = source.watch(other.instanceId, () => {});
    try {
      expect(await source.listSessions(first.target.instanceId)).toHaveLength(1);
      await appendFile(f.file, round("second"));
      const older = (await source.readNativeHistory(first.target.instanceId, f.id))!;
      await appendFile(f.file, round("third"));
      const newer = (await source.readNativeHistory(other.instanceId, f.id))!;
      expect(older.turns.map((turn) => turn.text)).toEqual(["QUESTION second", "ANSWER second"]);
      expect(newer.turns).toHaveLength(6);
      const latest = await first.hub.store.importHistory(other.instanceId, newer.metadata, newer.turns);
      await newer.acknowledge(latest.sessionId);
      const old = await first.hub.store.importHistory(first.target.instanceId, older.metadata, older.turns);
      await older.acknowledge(old.sessionId);
      expect(first.hub.store.get("SELECT source_revision FROM native_history_files")!.source_revision).toBe(
        sourceRevision(await stat(f.file)),
      );
      // The older instance has only committed two rounds; the newer shared
      // checkpoint must still supply the missing third round without raw IO.
      const before = source.metrics().bodyBytesRead,
        catchup = (await source.readNativeHistory(first.target.instanceId, f.id))!;
      expect(catchup.complete).toBe(true);
      expect(catchup.turns).toHaveLength(6);
      expect(source.metrics().bodyBytesRead).toBe(before);
      const repaired = await first.hub.store.importHistory(
        first.target.instanceId,
        catchup.metadata,
        catchup.turns,
      );
      await catchup.acknowledge(repaired.sessionId);
      expect(first.hub.store.turns(first.session.sessionId)).toHaveLength(6);
    } finally {
      stopFirst();
      stopOther();
    }
  });
});
