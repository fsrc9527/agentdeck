import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeHistory, claudeProjectDirectory } from "../src/claude-code/history.js";
import { ClaudeHistoryDocument } from "../src/claude-code/history-document.js";
import { JsonlTail } from "../src/history/jsonl.js";
import type { HistoryEvent } from "../src/types.js";

const temporaryRoot = await realpath(tmpdir()),
  cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
const at = "2026-12-02T05:00:00.000Z";
function human(id: string, cwd: string, text = "Native question") {
  return {
    type: "user",
    uuid: id,
    timestamp: at,
    cwd,
    sessionId: "native",
    message: { role: "user", content: [{ type: "text", text }] },
  };
}
function assistant(id: string, parentUuid: string, text: string) {
  return {
    type: "assistant",
    uuid: id,
    parentUuid,
    timestamp: at,
    message: {
      role: "assistant",
      model: "native-model",
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "PRIVATE_REASONING" },
        { type: "text", text },
      ],
    },
  };
}
function lines(rows: unknown[]) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

async function fixture() {
  const directory = await mkdtemp(join(temporaryRoot, "agentdeck-claude-history-"));
  cleanups.push(async () => {
    expect(dirname(await realpath(directory))).toBe(temporaryRoot);
    await rm(directory, { recursive: true, force: true });
  });
  const home = join(directory, "home"),
    cwd = join(directory, "project"),
    foreignCwd = join(directory, "foreign"),
    id = randomUUID();
  const project = claudeProjectDirectory(home, cwd),
    foreign = claudeProjectDirectory(home, foreignCwd);
  await mkdir(project, { recursive: true });
  await mkdir(foreign);
  await mkdir(cwd);
  await mkdir(foreignCwd);
  const file = join(project, `${id}.jsonl`),
    foreignFile = join(foreign, `${randomUUID()}.jsonl`);
  await writeFile(file, lines([human("first", cwd), assistant("answer-first", "first", "Native answer")]));
  await writeFile(
    foreignFile,
    lines([
      human("foreign", foreignCwd, "FOREIGN_PRIVATE_QUESTION"),
      assistant("foreign-answer", "foreign", "FOREIGN_PRIVATE_REPLY"),
    ]),
  );
  const source = new ClaudeHistory(home),
    events: HistoryEvent[] = [];
  const scope = { externalSessionIds: [], workspaceCwd: cwd };
  let stop = source.watch("instance", (event) => events.push(event), scope);
  cleanups.push(() => source.dispose());
  await source.listSessions("instance");
  return {
    directory,
    home,
    cwd,
    foreignCwd,
    project,
    file,
    foreignFile,
    id,
    source,
    events,
    scope,
    close() {
      stop();
    },
    open() {
      stop = source.watch("instance", (event) => events.push(event), scope);
    },
  };
}

describe("Claude Code native history", () => {
  it("discovers recent project histories when no directory is specified and stops reading on close", async () => {
    const f = await fixture();
    f.close();
    const stop = f.source.watch("desktop", (event) => f.events.push(event), { externalSessionIds: [] });
    const list = await f.source.listSessions("desktop");
    expect(new Set(list.map((session) => session.cwd))).toEqual(new Set([f.cwd, f.foreignCwd]));
    const other = list.find((session) => session.cwd === f.foreignCwd)!;
    expect((await f.source.readSessionTurns("desktop", other.sessionId)).at(-1)?.text).toBe(
      "FOREIGN_PRIVATE_REPLY",
    );
    stop();
    const reads = vi.spyOn(JsonlTail.prototype, "read");
    expect(await f.source.listSessions("desktop")).toEqual([]);
    expect(await f.source.readSessionTurns("desktop", other.sessionId)).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });
  it("groups public text and tool results by native human IDs while omitting setup and sidechain reasoning", () => {
    const doc = new ClaudeHistoryDocument("native"),
      cwd = join(tmpdir(), "claude-history");
    const rows = [
      human("first", cwd),
      {
        type: "attachment",
        uuid: "setup",
        parentUuid: "first",
        cwd,
        timestamp: at,
        attachment: { text: "PRIVATE_SETUP" },
      },
      {
        type: "assistant",
        uuid: "read",
        parentUuid: "setup",
        timestamp: at,
        message: {
          model: "native-model",
          content: [{ type: "tool_use", id: "call1", name: "Read", input: { file_path: "note.txt" } }],
        },
      },
      {
        type: "user",
        uuid: "result",
        parentUuid: "read",
        timestamp: at,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call1", content: "FULL_NATIVE_TOOL_RESULT" }],
        },
      },
      assistant("answer1", "result", "Public reply"),
      { ...human("setup-user", cwd, "PRIVATE_META"), parentUuid: "answer1", isMeta: true },
      { ...assistant("subagent", "first", "PRIVATE_SIDECHAIN"), isSidechain: true },
      human("second", cwd, "Native question"),
      assistant("answer2", "second", "Second reply"),
    ];
    for (let index = 0; index < rows.length; index++) doc.accept(rows[index], index);
    expect(doc.transcript.turns.map((turn) => turn.externalTurnId)).toEqual([
      "first",
      "first",
      "second",
      "second",
    ]);
    expect(doc.transcript.turns.map((turn) => turn.text)).toEqual([
      "Native question",
      "Public reply",
      "Native question",
      "Second reply",
    ]);
    expect(doc.transcript.turns[1]?.toolSteps[0]).toMatchObject({
      toolName: "Read",
      kind: "read",
      outputFull: "FULL_NATIVE_TOOL_RESULT",
      status: "ok",
    });
    expect(JSON.stringify(doc.transcript.turns)).not.toContain("PRIVATE");
  });

  it("preserves a native cancellation when a later human message starts another round", () => {
    const cwd = join(tmpdir(), "claude-history"),
      doc = new ClaudeHistoryDocument("native");
    const partial = assistant("partial", "first", "Partial response");
    partial.message.stop_reason = "tool_use";
    for (const [index, row] of [
      human("first", cwd),
      partial,
      human("cancel-marker", cwd, "[Request interrupted by user]"),
      human("second", cwd),
      assistant("last", "second", "Final response"),
    ].entries())
      doc.accept(row, index);
    expect(doc.transcript.turns).toHaveLength(4);
    expect(doc.transcript.turns[1]?.status).toBe("cancelled");
    expect(doc.transcript.turns[3]?.status).toBe("succeeded");
  });

  it("reads only the selected project's files, closes its watch and incrementally resumes the same native turns", async () => {
    const reads = vi.spyOn(JsonlTail.prototype, "read"),
      f = await fixture();
    expect(reads.mock.contexts.every((reader) => reader.path !== f.foreignFile)).toBe(true);
    const initial = await f.source.readSessionTurns("instance", f.id),
      ids = initial.map((turn) => turn.turnId);
    expect(initial.map((turn) => turn.text)).toEqual(["Native question", "Native answer"]);
    f.close();
    await delay(100);
    reads.mockClear();
    await appendFile(
      f.file,
      lines([human("second", f.cwd, "CLI follow-up"), assistant("answer-second", "second", "CLI reply")]),
    );
    await delay(120);
    expect(reads).not.toHaveBeenCalled();
    expect(await f.source.readSessionTurns("instance", f.id)).toEqual([]);
    f.open();
    await f.source.listSessions("instance");
    const next = await f.source.readSessionTurns("instance", f.id);
    expect(next).toHaveLength(4);
    expect(next.slice(0, 2).map((turn) => turn.turnId)).toEqual(ids);
    expect(next.at(-1)?.text).toBe("CLI reply");
    expect(f.source.session("instance", f.id)).toMatchObject({ cwd: f.cwd, currentModel: "native-model" });
  });

  it("handles a project created after opening, custom titles, rewrites and deletion", async () => {
    const f = await fixture(),
      nextCwd = join(f.directory, "new-project"),
      scope = { ...f.scope, workspaceCwd: nextCwd };
    const stop = f.source.watch("new-instance", (event) => f.events.push(event), scope);
    cleanups.push(async () => stop());
    expect(await f.source.listSessions("new-instance")).toEqual([]);
    const project = claudeProjectDirectory(f.home, nextCwd),
      id = randomUUID(),
      file = join(project, `${id}.jsonl`);
    await mkdir(project, { recursive: true });
    await writeFile(
      file,
      lines([
        human("fresh", nextCwd),
        assistant("fresh-answer", "fresh", "New project answer"),
        { type: "custom-title", sessionId: id, customTitle: "Renamed native task" },
      ]),
    );
    expect((await f.source.listSessions("new-instance"))[0]?.title).toBe("Renamed native task");
    await writeFile(
      file,
      lines([
        human("fresh", nextCwd),
        assistant("fresh-answer", "fresh", "Rewritten response longer than the original"),
      ]),
    );
    await expect
      .poll(async () => (await f.source.readSessionTurns("new-instance", id))[1]?.text, { timeout: 5000 })
      .toBe("Rewritten response longer than the original");
    await rm(file);
    await expect
      .poll(async () => (await f.source.listSessions("new-instance")).length, { timeout: 5000 })
      .toBe(0);
    expect(f.events.some((event) => event.type === "removed" && event.externalSessionId === id)).toBe(true);
  });

  it("filters colliding encoded directories by the native cwd and ignores nested subagent logs", async () => {
    const f = await fixture(),
      collisionId = randomUUID(),
      collision = join(f.project, `${collisionId}.jsonl`);
    await writeFile(
      collision,
      lines([
        human("collision", f.foreignCwd, "WRONG_WORKSPACE"),
        assistant("collision-answer", "collision", "WRONG_WORKSPACE_REPLY"),
      ]),
    );
    const nested = join(f.project, f.id, "subagents");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "agent-hidden.jsonl"), lines([human("hidden", f.cwd, "PRIVATE_SUBAGENT")]));
    await delay(150);
    expect((await f.source.listSessions("instance")).map((session) => session.externalSessionId)).toEqual([
      f.id,
    ]);
    expect(await f.source.readSessionTurns("instance", collisionId)).toEqual([]);
    expect(JSON.stringify(await f.source.readSessionTurns("instance", f.id))).not.toContain(
      "PRIVATE_SUBAGENT",
    );
  });
});
