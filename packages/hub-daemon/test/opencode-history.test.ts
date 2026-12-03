import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { SqliteSessionHistory } from "@agentdeck/adapters/history";
import { MockAdapter, AdapterRegistry, type AgentAdapter, type HistoryEvent } from "@agentdeck/adapters";
import { Hub, humanIdentity } from "../src/hub.js";
import { Store } from "../src/db/store.js";

it("imports public rows from both OpenCode layouts, tails changes, and closes the read-only database with the pool", async () => {
  const root = realpathSync(tmpdir()),
    directory = mkdtempSync(join(root, "agentdeck-opencode-history-"));
  const file = join(directory, "opencode.db"),
    writer = new DatabaseSync(file),
    history = new SqliteSessionHistory(file);
  const mock = new MockAdapter(5);
  const adapter: AgentAdapter = {
    agentType: "opencode",
    detectInstallation: () => mock.detectInstallation(),
    discoverCapabilities: () => mock.discoverCapabilities(),
    startTurn: () => {
      throw new Error("No model request in history verification");
    },
    cancelTurn: async () => {},
    watchExternalChanges: (id: string, callback: (event: HistoryEvent) => void) =>
      history.watch(id, callback),
    listSessions: (id) => history.listSessions(id),
    readSessionTurns: (id, session) => history.readSessionTurns(id, session),
    readNativeHistory: (id, session) => history.readNativeHistory(id, session),
    dispose: () => history.dispose(),
  };
  const hub = new Hub(new Store(":memory:"), new AdapterRegistry([adapter, mock]));
  try {
    writer.exec("PRAGMA journal_mode=WAL");
    writer.exec(
      [
        "CREATE TABLE session(id TEXT PRIMARY KEY,project_id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER)",
        "CREATE TABLE session_v2(id TEXT PRIMARY KEY,project_id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER)",
        "CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT,time_created INTEGER,time_updated INTEGER)",
        "CREATE TABLE part(id TEXT PRIMARY KEY,session_id TEXT,message_id TEXT,data TEXT,time_created INTEGER,time_updated INTEGER)",
        "CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,data TEXT,time_created INTEGER,time_updated INTEGER)",
        "CREATE TABLE session_part(session_id TEXT,message_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT,time_created INTEGER,time_updated INTEGER)",
        "CREATE TABLE project(id TEXT,worktree TEXT)",
        "CREATE TABLE credential(token TEXT)",
        "INSERT INTO credential VALUES('SECRET_ACCOUNT_ROW')",
      ].join(";"),
    );
    writer.prepare("INSERT INTO project VALUES(?,?)").run("local", directory);
    writer
      .prepare("INSERT INTO session VALUES(?,?,?,?,?,?)")
      .run("legacy", "local", directory, "Legacy", 100, 300);
    writer
      .prepare("INSERT INTO session_v2 VALUES(?,?,?,?,?,?)")
      .run("modern", "local", "", "Modern", 100, 400);
    const legacyMessage = writer.prepare("INSERT INTO message VALUES(?,?,?,?,?)"),
      legacyPart = writer.prepare("INSERT INTO part VALUES(?,?,?,?,?,?)");
    legacyMessage.run("user-a", "legacy", JSON.stringify({ role: "user" }), 100, 100);
    legacyMessage.run(
      "assistant-a",
      "legacy",
      JSON.stringify({
        role: "assistant",
        parentID: "user-a",
        providerID: "example",
        modelID: "model",
        finish: "stop",
      }),
      110,
      110,
    );
    legacyPart.run(
      "part-user",
      "legacy",
      "user-a",
      JSON.stringify({ type: "text", text: "LEGACY_QUESTION" }),
      100,
      100,
    );
    legacyPart.run(
      "part-assistant",
      "legacy",
      "assistant-a",
      JSON.stringify({ type: "text", text: "LEGACY_ANSWER" }),
      110,
      110,
    );
    const modernMessage = writer.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?,?)");
    modernMessage.run("user-b", "modern", "user", 1, JSON.stringify({ text: "MODERN_QUESTION" }), 200, 200);
    modernMessage.run(
      "assistant-b",
      "modern",
      "assistant",
      2,
      JSON.stringify({
        model: { id: "ex", providerID: "test", variant: "low" },
        content: [
          { type: "reasoning", text: "PRIVATE_REASONING" },
          { type: "text", text: "MODERN_ANSWER" },
          {
            type: "tool",
            id: "call-a",
            name: "read",
            state: {
              status: "completed",
              input: { path: "note.txt", token: "PRIVATE_ARGUMENT" },
              content: [
                {
                  type: "text",
                  text: "PUBLIC_RESULT\n-----BEGIN PRIVATE KEY-----\nPRIVATE_KEY_MATERIAL\n-----END PRIVATE KEY-----",
                },
              ],
            },
          },
        ],
        finish: "stop",
      }),
      210,
      210,
    );
    const original = readFileSync(file),
      agent = await hub.open({ agentType: "opencode" });
    await expect.poll(() => hub.state().history[agent.instanceId]?.state).toBe("ready");
    const sessions = hub.store.sessions(agent.instanceId);
    expect(sessions.map((session) => session.title)).toEqual(["Modern", "Legacy"]);
    expect(history.findUserTurn("legacy", "LEGACY_QUESTION", 100)).toBe("user-a");
    expect(history.findUserTurn("modern", "MODERN_QUESTION", 200)).toBe("user-b");
    expect(history.findUserTurn("modern", "MODERN_QUESTION", 201)).toBeUndefined();
    const modern = sessions[0]!;
    expect(modern.cwd).toBe(directory);
    const read = () =>
      hub.call(
        "hub_get_snapshot",
        { instance_id: agent.instanceId, session_id: modern.sessionId, detail_level: "turns" },
        humanIdentity,
      );
    const first = await read();
    expect(first.turns.map((turn: any) => turn.text)).toEqual(["MODERN_QUESTION", "MODERN_ANSWER"]);
    expect(JSON.stringify(first)).not.toMatch(
      /PRIVATE_REASONING|SECRET_ACCOUNT_ROW|PRIVATE_ARGUMENT|PRIVATE_KEY_MATERIAL/,
    );
    expect(first.turns[1].toolSteps[0].outputPreview).toContain("PUBLIC_RESULT");
    const rows = history.metrics().rowsRead;
    hub.history.refresh(agent.instanceId);
    await expect
      .poll(() => hub.state().history[agent.instanceId]?.syncedAt)
      .not.toBe(agent.historySync?.syncedAt);
    expect(history.metrics().rowsRead).toBe(rows);
    modernMessage.run("user-c", "modern", "user", 3, JSON.stringify({ text: "NEXT_QUESTION" }), 450, 450);
    modernMessage.run(
      "assistant-c",
      "modern",
      "assistant",
      4,
      JSON.stringify({ content: [{ type: "text", text: "NEXT_ANSWER" }], finish: "stop" }),
      460,
      460,
    );
    writer.prepare("UPDATE session_v2 SET time_updated=460 WHERE id='modern'").run();
    hub.history.refresh(agent.instanceId);
    await expect
      .poll(async () => (await read()).turns.map((turn: any) => turn.text))
      .toEqual(["MODERN_QUESTION", "MODERN_ANSWER", "NEXT_QUESTION", "NEXT_ANSWER"]);
    expect(history.metrics().rowsRead - rows).toBe(3); // Two appends and the row on the shared timestamp boundary.
    expect(readFileSync(file)).toEqual(original);
    await hub.close(agent.instanceId);
    expect(history.metrics().connectionOpen).toBe(0);
    await expect(read()).rejects.toMatchObject({ code: "AGENT_NOT_OPEN" });
    expect((await hub.call("hub_search_context", { query: "NEXT_ANSWER" }, humanIdentity)).hits).toEqual([]);
    await hub.open({ agentType: "opencode", instanceId: agent.instanceId });
    await expect.poll(() => hub.state().history[agent.instanceId]?.state).toBe("ready");
    const restored = (await read()).turns;
    expect(restored).toHaveLength(4);
    expect(restored.slice(0, 2).map((turn: any) => turn.turnId)).toEqual(
      first.turns.map((turn: any) => turn.turnId),
    );
    expect(hub.store.sessions(agent.instanceId)).toHaveLength(2);
  } finally {
    await hub.dispose();
    writer.close();
    const owned = realpathSync(directory);
    expect(dirname(owned)).toBe(root);
    rmSync(owned, { recursive: true, force: true });
  }
});
