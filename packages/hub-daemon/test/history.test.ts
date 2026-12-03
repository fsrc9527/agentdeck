import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as yieldLoop, setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AdapterRegistry,
  MockAdapter,
  type AgentAdapter,
  type AdapterTurnEvent,
  type AdapterTurnRequest,
  type HistoryEvent,
  type HistoryScope,
  type NativeHistoryCache,
} from "@agentdeck/adapters";
import { CodexHistory, JsonlTail, historySession } from "@agentdeck/adapters/history";
import { Hub } from "../src/hub.js";
import { Store } from "../src/db/store.js";

const temporaryRoot = await realpath(tmpdir());
const directories: string[] = [];
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const directory of directories.splice(0)) {
    expect(dirname(await realpath(directory))).toBe(temporaryRoot);
    await rm(directory, { recursive: true, force: true });
  }
});

function record(type: string, payload: unknown, timestamp: string) {
  return JSON.stringify({ type, timestamp, payload });
}
function round(
  id: string,
  cwd: string,
  prompt: string,
  answer: string,
  timestamp: string,
  effort = "low",
  tools = false,
) {
  const rows = [
    record(
      "event_msg",
      { type: "task_started", turn_id: id, started_at: Math.floor(Date.parse(timestamp) / 1000) },
      timestamp,
    ),
    record(
      "response_item",
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "SETUP_PRIVATE" }],
        internal_chat_message_metadata_passthrough: {
          turn_id: id,
          content_item_kinds: ["environments.environment_context"],
        },
      },
      timestamp,
    ),
    record("turn_context", { turn_id: id, cwd, model: "mock/fast", effort }, timestamp),
    record(
      "response_item",
      {
        type: "message",
        role: "user",
        id: `${id}-user`,
        content: [{ type: "input_text", text: prompt }],
        internal_chat_message_metadata_passthrough: { turn_id: id, content_item_kinds: ["user.text"] },
      },
      timestamp,
    ),
    record("response_item", { type: "reasoning", summary: [{ text: "REASONING_PRIVATE" }] }, timestamp),
  ];
  if (tools)
    rows.push(
      record(
        "response_item",
        {
          type: "function_call",
          call_id: `${id}-tool`,
          name: "functions.exec_command",
          arguments: JSON.stringify({ cmd: "Get-Content note.txt" }),
        },
        timestamp,
      ),
      record(
        "response_item",
        {
          type: "function_call_output",
          call_id: `${id}-tool`,
          output: "SOURCE_MARKER read from the native tool",
        },
        timestamp,
      ),
    );
  rows.push(
    record(
      "response_item",
      {
        type: "message",
        role: "assistant",
        id: `${id}-assistant`,
        phase: "final",
        content: [{ type: "output_text", text: answer }],
      },
      timestamp,
    ),
    record(
      "event_msg",
      { type: "task_complete", turn_id: id, completed_at: Math.floor(Date.parse(timestamp) / 1000) },
      timestamp,
    ),
  );
  return rows.join("\n") + "\n";
}

class HistoryFixtureAdapter implements AgentAdapter {
  readonly agentType = "history-fixture";
  readonly source: CodexHistory;
  lastRequest?: AdapterTurnRequest;
  readCount = 0;
  constructor(
    readonly home: string,
    readonly file: string,
    readonly nativeId: string,
  ) {
    this.source = new CodexHistory(home);
  }
  async detectInstallation() {
    return { installed: true, version: "fixture" };
  }
  async discoverCapabilities() {
    return { ...(await new MockAdapter().discoverCapabilities()), agentType: this.agentType };
  }
  listSessions(instanceId: string) {
    return this.source.listSessions(instanceId);
  }
  readSessionMeta(instanceId: string, id: string) {
    return this.source.session(instanceId, id);
  }
  async readSessionTurns(instanceId: string, id: string) {
    const turns = await this.source.readSessionTurns(instanceId, id);
    this.readCount++;
    return turns;
  }
  configureHistoryCache(cache: NativeHistoryCache) {
    this.source.configureHistoryCache(cache);
  }
  async readNativeHistory(instanceId: string, id: string) {
    const read = await this.source.readNativeHistory(instanceId, id);
    this.readCount++;
    return read;
  }
  watchExternalChanges(instanceId: string, callback: (event: HistoryEvent) => void) {
    return this.source.watch(instanceId, callback);
  }
  async startTurn(req: AdapterTurnRequest, emit: (event: AdapterTurnEvent) => void) {
    this.lastRequest = req;
    emit({ type: "session", externalSessionId: this.nativeId });
    emit({ type: "native_turn", externalTurnId: req.runId });
    const step = {
      stepId: `owned:${req.runId}`,
      toolName: "Read",
      kind: "read" as const,
      target: "note.txt",
      status: "ok" as const,
      outputFull: "HUB_OWNED_TOOL",
    };
    emit({ type: "tool", step });
    const answer = "FOLLOWUP " + req.prompt;
    await appendFile(
      this.file,
      round(req.runId, req.cwd, req.prompt, answer, new Date().toISOString(), req.effort),
    );
    await delay(60, undefined, { signal: req.signal });
    emit({ type: "text", text: answer });
    return { externalSessionId: this.nativeId, answer, model: req.model, effort: req.effort };
  }
  async cancelTurn() {}
  async dispose() {
    await this.source.dispose();
  }
}

async function fixture() {
  const directory = await mkdtemp(join(temporaryRoot, "agentdeck-history-hub-"));
  directories.push(directory);
  const home = join(directory, "native"),
    project = join(directory, "project"),
    day = join(home, "sessions", "2026", "12", "02");
  await mkdir(day, { recursive: true });
  await mkdir(project);
  const id = randomUUID(),
    time = new Date(Date.now() - 3600000).toISOString();
  const file = join(day, `rollout-2026-12-02T01-00-00-${id}.jsonl`);
  await writeFile(
    file,
    record(
      "session_meta",
      { id, cwd: project, timestamp: time, base_instructions: { text: "SYSTEM_PRIVATE" } },
      time,
    ) +
      "\n" +
      round("external-first", project, "Native question", "Native answer", time, "low", true),
  );
  await writeFile(
    join(home, "session_index.jsonl"),
    JSON.stringify({ id, thread_name: "External native discussion", updated_at: time }) + "\n",
  );
  const adapter = new HistoryFixtureAdapter(home, file, id),
    hub = new Hub(new Store(":memory:"), new AdapterRegistry([new MockAdapter(), adapter]));
  cleanup.push(() => hub.dispose());
  const master = await hub.open({ agentType: "mock", cwd: directory });
  hub.setRole(master.instanceId, "master");
  const identity = hub.registry.authenticate(hub.registry.credentials(master.instanceId));
  const target = await hub.open({ agentType: adapter.agentType, cwd: directory });
  await expect.poll(() => hub.state().history[target.instanceId]?.state).toBe("ready");
  return {
    directory,
    project,
    home,
    file,
    nativeId: id,
    adapter,
    hub,
    identity,
    target,
    session: hub.store.sessions(target.instanceId)[0]!,
  };
}

describe("Native history in the active pool", () => {
  it("reconciles a silent native catalogue and stops periodic reads when its instance closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let available = false,
      lists = 0;
    const at = new Date().toISOString(),
      metadata = {
        externalSessionId: "silent-session",
        title: "Recovered native session",
        cwd: process.cwd(),
        createdAt: at,
        updatedAt: at,
        status: "idle",
      };
    const adapter: AgentAdapter = {
      agentType: "silent-history",
      detectInstallation: async () => ({ installed: true }),
      discoverCapabilities: async () => ({
        ...(await new MockAdapter().discoverCapabilities()),
        agentType: "silent-history",
      }),
      startTurn: async () => {
        throw new Error("No model request is allowed in this test.");
      },
      cancelTurn: async () => {},
      watchExternalChanges: () => () => {},
      listSessions: async (instanceId) => {
        lists++;
        return available ? [historySession(instanceId, metadata)] : [];
      },
      readSessionTurns: async () =>
        ["user", "assistant"].map((role, index) => ({
          turnId: `silent:${role}`,
          sessionId: metadata.externalSessionId,
          index: index + 1,
          role: role as "user" | "assistant",
          source: "external_sync",
          status: "succeeded",
          summary: role,
          text: role,
          toolSteps: [],
          touchedFiles: [],
          startedAt: at,
          revision: "1",
          externalTurnId: "silent-turn",
        })),
    };
    const hub = new Hub(new Store(":memory:"), new AdapterRegistry([adapter]));
    cleanup.push(() => hub.dispose());
    const target = await hub.open({ agentType: adapter.agentType, cwd: process.cwd() });
    await vi.advanceTimersByTimeAsync(50);
    await yieldLoop();
    expect(hub.store.sessions(target.instanceId)).toEqual([]);
    available = true;
    await vi.advanceTimersByTimeAsync(5000);
    await yieldLoop();
    await yieldLoop();
    const session = hub.store.sessions(target.instanceId)[0]!;
    expect(session.title).toBe(metadata.title);
    expect(hub.store.turns(session.sessionId)).toHaveLength(2);
    await hub.close(target.instanceId);
    const before = lists;
    await vi.advanceTimersByTimeAsync(15000);
    expect(lists).toBe(before);
  });
  it("imports public dialogue and full tool output, pauses reads on close and resumes without duplicate turns", async () => {
    const f = await fixture();
    const snapshot = await f.hub.call(
      "hub_get_snapshot",
      { instance_id: f.target.instanceId, detail_level: "turns" },
      f.identity,
    );
    expect(snapshot.turns.map((turn: any) => turn.text)).toEqual(["Native question", "Native answer"]);
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE");
    expect(snapshot.turns[1].model).toBe("mock/fast");
    expect(snapshot.turns[1].endedAt).toMatch(/^\d{4}-/);
    const step = snapshot.turns[1].toolSteps[0];
    const raw = await f.hub.call(
      "hub_get_snapshot",
      { instance_id: f.target.instanceId, detail_level: "raw_step", step_id: step.stepId },
      f.identity,
    );
    expect(raw.output).toContain("SOURCE_MARKER");
    expect(
      (await f.hub.call("hub_search_context", { query: "SOURCE_MARKER" }, f.identity)).hits.length,
    ).toBeGreaterThan(0);
    const turnIds = snapshot.turns.map((turn: any) => turn.turnId);
    await f.hub.close(f.target.instanceId);
    await delay(100);
    const reads = vi.spyOn(JsonlTail.prototype, "read");
    await appendFile(
      f.file,
      round("external-second", f.project, "Desktop follow-up", "Desktop reply", new Date().toISOString()),
    );
    await delay(180);
    expect(reads).not.toHaveBeenCalled();
    await expect(
      f.hub.call("hub_get_snapshot", { instance_id: f.target.instanceId }, f.identity),
    ).rejects.toMatchObject({ code: "AGENT_NOT_OPEN" });
    await f.hub.open({ agentType: f.adapter.agentType, cwd: f.directory, instanceId: f.target.instanceId });
    await expect.poll(() => f.hub.store.turns(f.session.sessionId, undefined, 20).length).toBe(4);
    const turns = f.hub.store.turns(f.session.sessionId, undefined, 20);
    expect(turns.slice(0, 2).map((turn) => turn.turnId)).toEqual(turnIds);
    expect(turns[3]!.text).toBe("Desktop reply");
  });

  it("continues an imported session in its native directory and preserves ownership and raw-step links during reconciliation", async () => {
    const f = await fixture();
    const task = await f.hub.call(
      "hub_dispatch",
      {
        instance_id: f.target.instanceId,
        target: { strategy: "resume_session", session_id: f.session.sessionId },
        prompt: "SAME_PROMPT",
        effort: "high",
        wait_mode: "sync",
      },
      f.identity,
    );
    expect(task.status).toBe("succeeded");
    expect(f.adapter.lastRequest!.cwd).toBe(f.project);
    const before = f.hub.store.turns(f.session.sessionId, undefined, 20);
    const own = before.find((turn) => turn.text === "FOLLOWUP SAME_PROMPT")!;
    const sourceStepId = own.toolSteps[0]!.stepId;
    const previousReads = f.adapter.readCount;
    f.hub.history.refresh(f.target.instanceId);
    await expect.poll(() => f.adapter.readCount).toBeGreaterThan(previousReads);
    await expect.poll(() => f.hub.state().history[f.target.instanceId]?.state).toBe("ready");
    const after = f.hub.store.turns(f.session.sessionId, undefined, 20);
    expect(after).toHaveLength(4);
    expect(after[3]!.turnId).toBe(own.turnId);
    expect(after[3]!.source).toBe("hub_dispatch");
    expect(after[3]!.toolSteps.map((step) => step.stepId)).toEqual([sourceStepId]);
    expect(f.hub.store.step(sourceStepId)?.outputFull).toBe("HUB_OWNED_TOOL");
    expect(f.hub.store.session(f.session.sessionId)!.currentEffort).toBe("high");
    await appendFile(
      f.file,
      round(
        "manual-third",
        f.project,
        "SAME_PROMPT",
        "MANUAL_DISTINCT_REPLY",
        new Date(Date.now() + 1000).toISOString(),
        "high",
      ),
    );
    await expect.poll(() => f.hub.store.turns(f.session.sessionId, undefined, 20).length).toBe(6);
    const final = f.hub.store.turns(f.session.sessionId, undefined, 20);
    expect(final[4]!.source).toBe("external_sync");
    expect(final[5]!.text).toBe("MANUAL_DISTINCT_REPLY");
  });

  it("rechecks inherited native settings when they change during capability discovery", async () => {
    const f = await fixture(),
      discover = f.adapter.discoverCapabilities.bind(f.adapter);
    let changed = false;
    f.adapter.discoverCapabilities = async () => {
      if (!changed) {
        changed = true;
        f.hub.store.run(
          "UPDATE sessions SET current_model='mock/deep',current_effort='high' WHERE session_id=?",
          f.session.sessionId,
        );
      }
      return discover();
    };
    f.hub.engine.capabilityCache.clear();
    const task = await f.hub.call(
      "hub_dispatch",
      {
        instance_id: f.target.instanceId,
        target: { strategy: "resume_session", session_id: f.session.sessionId },
        prompt: "INHERIT_LATEST_CONTEXT",
        wait_mode: "sync",
      },
      f.identity,
    );
    expect(task).toMatchObject({ status: "succeeded", resolved_model: "mock/deep", resolved_effort: "high" });
    expect(f.adapter.lastRequest).toMatchObject({ model: "mock/deep", effort: "high", cwd: f.project });
  });

  it("fails a pending write if the native workspace changes before approval and never starts the adapter", async () => {
    const f = await fixture();
    const task = await f.hub.call(
      "hub_dispatch",
      {
        instance_id: f.target.instanceId,
        target: { strategy: "resume_session", session_id: f.session.sessionId },
        prompt: "ONLY_APPROVED_WORKSPACE",
        edit: true,
      },
      f.identity,
    );
    expect(task.status).toBe("waiting_approval");
    f.hub.store.run("UPDATE sessions SET cwd=? WHERE session_id=?", f.directory, f.session.sessionId);
    f.hub.engine.approve(task.task_id, "session");
    expect(f.hub.store.task(task.task_id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("changed its workspace"),
    });
    expect(f.adapter.lastRequest).toBeUndefined();
    expect(f.hub.store.turns(f.session.sessionId).map((turn) => turn.text)).toEqual([
      "Native question",
      "Native answer",
    ]);
  });

  it("rebuilds an in-place rewritten transcript using fresh revisions and removes deleted external-only conversations", async () => {
    const f = await fixture();
    const originalId = f.session.sessionId;
    const time = new Date(Date.now() - 3600000).toISOString();
    await writeFile(
      f.file,
      record("session_meta", { id: f.nativeId, cwd: f.project, timestamp: time }, time) +
        "\n" +
        round("external-first", f.project, "Native question", "Rewritten answer longer than before", time),
    );
    await expect
      .poll(() => f.hub.store.turns(originalId, undefined, 20)[1]?.text)
      .toBe("Rewritten answer longer than before");
    expect(f.hub.store.turns(originalId, undefined, 20)).toHaveLength(2);
    await rm(f.file);
    await expect.poll(() => f.hub.store.session(originalId)).toBeUndefined();
    expect(f.hub.store.search("Native", [f.target.instanceId], 10)).toEqual([]);
  });

  it("upgrades existing version-one history without losing saved dialogue", async () => {
    const directory = await mkdtemp(join(temporaryRoot, "agentdeck-history-migration-"));
    directories.push(directory);
    const path = join(directory, "hub.sqlite"),
      store = new Store(path);
    store.run(
      "INSERT INTO agent_instances(instance_id,agent_type,display_name,is_open,hub_role,workspace_cwd,auth_token_hash,updated_at) VALUES('a','mock','a',1,'off',?,'none',?)",
      directory,
      new Date().toISOString(),
    );
    const session = store.createSession("a", "Stored conversation", directory, "manual", null, false);
    store.addTurn(session.sessionId, "user", "PRESERVE_ME", "human");
    store.db.exec(
      "DROP INDEX turns_native_identity; DROP TABLE context_fts_keys; ALTER TABLE turns DROP COLUMN external_turn_id; ALTER TABLE turns DROP COLUMN task_id; ALTER TABLE tool_steps DROP COLUMN content_hash",
    );
    store.db.exec(
      "ALTER TABLE agent_instances DROP COLUMN history_cwd; ALTER TABLE agent_instances ADD COLUMN hosting_mode TEXT NOT NULL DEFAULT 'native'; PRAGMA user_version=1",
    );
    store.close();
    const reopened = new Store(path);
    try {
      expect(reopened.turns(session.sessionId)[0]!.text).toBe("PRESERVE_ME");
      expect(reopened.get("PRAGMA user_version")!.user_version).toBe(8);
      expect(reopened.instance("a")?.history_cwd).toBe(directory);
      expect(reopened.all("PRAGMA table_info(agent_instances)").map((column) => column.name)).not.toContain(
        "hosting_mode",
      );
      expect(reopened.search("PRESERVE_ME", ["a"], 10)).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });
});
