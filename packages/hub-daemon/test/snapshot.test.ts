import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdapterRegistry, MockAdapter } from "@agentdeck/adapters";
import { Store } from "../src/db/store.js";
import { Hub } from "../src/hub.js";
import type { HubIdentity } from "@agentdeck/protocol";

let hub: Hub, worker: string, master: string, identity: HubIdentity;
beforeEach(async () => {
  hub = new Hub(new Store(":memory:"), new AdapterRegistry([new MockAdapter(1)]));
  master = (await hub.open({ agentType: "mock", cwd: process.cwd() })).instanceId;
  worker = (await hub.open({ agentType: "mock", cwd: process.cwd() })).instanceId;
  hub.setRole(master, "master");
  identity = hub.registry.authenticate(hub.registry.credentials(master));
});
afterEach(async () => {
  await hub.dispose();
});
function session(title = "Snapshot fixture") {
  const session = hub.store.createSession(worker, title, process.cwd(), "manual", null, false);
  hub.store.run(
    "UPDATE agent_instances SET active_session_id=? WHERE instance_id=?",
    session.sessionId,
    worker,
  );
  return session;
}
const read = (input: Record<string, unknown> = {}) =>
  hub.call("hub_get_snapshot", { instance_id: worker, detail_level: "turns", ...input }, identity);

describe("bounded history snapshots", () => {
  it("pages more than 100 rounds without omitting, duplicating or reordering messages", async () => {
    const current = session(),
      expected: string[] = [];
    hub.store.transaction(() => {
      for (let round = 0; round < 130; round++) {
        expected.push(hub.store.addTurn(current.sessionId, "user", `QUESTION-${round}`, "human"));
        const answer = hub.store.addTurn(current.sessionId, "assistant", `ANSWER-${round}`, "human");
        expected.push(answer);
        hub.store.updateTurn(answer, `ANSWER-${round}`, "succeeded");
        hub.store.putStep(answer, {
          stepId: `step-${round}`,
          toolName: "Read",
          kind: "read",
          status: "ok",
          outputFull: "公开输出\n".repeat(1000) + `END-${round}`,
        });
      }
    });
    const found: any[] = [];
    let before: number | undefined;
    do {
      const page = await read({ last_n_turns: 17, before_turn_index: before, max_chars: 40000 });
      found.unshift(...page.turns);
      before = page.next_before_turn_index ?? undefined;
    } while (before);
    expect(found.map((turn) => turn.turnId)).toEqual(expected);
    expect(found.map((turn) => turn.index)).toEqual(Array.from({ length: 260 }, (_, index) => index + 1));
    expect(found.every((turn) => turn.toolSteps.every((step: any) => step.outputFull === undefined))).toBe(
      true,
    );
    const overview = await read({ detail_level: "overview" });
    expect(overview.turns).toHaveLength(6);
    expect(overview.turns.every((turn: any) => turn.toolSteps.length === 0)).toBe(true);
    expect(JSON.stringify(overview)).not.toContain("END-129");
  });
  it("reconstructs long Unicode text and tool outputs exactly from their returned cursors", async () => {
    const current = session(),
      original = "\uFEFF" + "中文🙂e\u0301行\n".repeat(300) + "\0" + "继续🙂\n".repeat(400),
      turnId = hub.store.addTurn(current.sessionId, "assistant", original, "human");
    hub.store.updateTurn(turnId, original, "succeeded");
    hub.store.putStep(turnId, {
      stepId: "unicode-output",
      toolName: "Read",
      kind: "read",
      status: "ok",
      outputFull: original + "OUTPUT-END",
    });
    let text = "",
      offset = 0;
    do {
      const page = await read({ turn_id: turnId, text_offset: offset, max_chars: 1000 });
      const turn = page.turns[0];
      text += turn.text;
      expect(turn.text).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
      );
      offset = turn.next_text_offset;
    } while (offset !== null);
    expect(text).toBe(original);
    let output = "";
    offset = 0;
    do {
      const page = await read({
        detail_level: "raw_step",
        step_id: "unicode-output",
        output_offset: offset,
        max_chars: 1000,
      });
      output += page.output;
      offset = page.next_output_offset;
    } while (offset !== null);
    expect(output).toBe(original + "OUTPUT-END");
    await expect(
      read({ detail_level: "raw_step", step_id: "unicode-output", output_offset: 1 }),
    ).rejects.toMatchObject({ code: "INVALID_TEXT_CURSOR" });
    const beyond = await read({ detail_level: "raw_step", step_id: "unicode-output", output_offset: 999999 });
    expect(beyond.output).toBe("");
    expect(beyond.next_output_offset).toBeNull();
  });
  it("pages a large tool list and scopes each turn and raw output to its owning session", async () => {
    const current = session(),
      turnId = hub.store.addTurn(current.sessionId, "assistant", "many tools", "human");
    for (let index = 0; index < 45; index++)
      hub.store.putStep(turnId, {
        stepId: `many-${index}`,
        toolName: "Read",
        kind: "read",
        status: "ok",
        outputFull: `output ${index}`,
      });
    const initial = await read();
    expect(initial.turns[0].next_step_offset).not.toBeNull();
    const ids: string[] = [];
    let offset = 0;
    do {
      const page = await read({ turn_id: turnId, step_offset: offset, max_chars: 1000 });
      ids.push(...page.turns[0].toolSteps.map((step: any) => step.stepId));
      offset = page.turns[0].next_step_offset;
    } while (offset !== null);
    expect(ids).toEqual(Array.from({ length: 45 }, (_, index) => `many-${index}`));
    const other = session("Another session");
    await expect(read({ session_id: other.sessionId, turn_id: turnId })).rejects.toMatchObject({
      code: "TURN_NOT_FOUND",
    });
    await expect(
      read({ session_id: other.sessionId, detail_level: "raw_step", step_id: "many-0" }),
    ).rejects.toMatchObject({ code: "STEP_NOT_FOUND" });
    await expect(read({ step_offset: 3 })).rejects.toMatchObject({ code: "TURN_PAGE_TARGET_REQUIRED" });
    await expect(
      read({ session_id: current.sessionId, turn_id: turnId, before_turn_index: 2 }),
    ).rejects.toMatchObject({ code: "CONFLICTING_PAGE_TARGET" });
  });
  it("pages full errors independently of normal output and records provider failures as host diagnostics", async () => {
    const diagnostic = "诊断🙂 detail\n".repeat(400) + "ERROR-END";
    const current = session(),
      turnId = hub.store.addTurn(current.sessionId, "assistant", "tool error", "human");
    hub.store.putStep(turnId, {
      stepId: "error-only",
      toolName: "Read",
      kind: "read",
      status: "error",
      outputFull: "partial normal output",
      error: diagnostic,
    });
    expect((await read({ detail_level: "raw_step", step_id: "error-only" })).output).toBe(
      "partial normal output",
    );
    let text = "",
      offset = 0;
    do {
      const page = await read({
        detail_level: "raw_step",
        step_id: "error-only",
        step_field: "error",
        output_offset: offset,
        max_chars: 1000,
      });
      text += page.output;
      offset = page.next_output_offset;
    } while (offset !== null);
    expect(text).toBe(diagnostic);
    hub.registry.adapters.get("mock").startTurn = async () => {
      throw new Error(diagnostic);
    };
    const task = await hub.call(
      "hub_dispatch",
      { instance_id: worker, prompt: "PROVIDER_FAILURE", wait_mode: "sync" },
      identity,
    );
    expect(task.status).toBe("failed");
    const page = await read({ session_id: task.target_session_id });
    const failure = page.turns
      .flatMap((turn: any) => turn.toolSteps)
      .find((step: any) => step.toolName === "AgentDeck failure");
    expect(failure).toBeDefined();
    expect(
      (await read({ session_id: task.target_session_id, detail_level: "raw_step", step_id: failure.stepId }))
        .output,
    ).toBe(diagnostic);
  });
  it("exposes independent revisions for content, tools and metadata while reading bounded previews", async () => {
    const current = session(),
      turnId = hub.store.addTurn(current.sessionId, "assistant", "first text", "human");
    hub.store.putStep(turnId, {
      stepId: "changing-step",
      toolName: "Read",
      kind: "read",
      status: "ok",
      outputFull: "same prefix ".repeat(100) + "old tail",
    });
    const first = (await read({ turn_id: turnId })).turns[0];
    hub.store.updateTurn(turnId, "first text", "succeeded");
    const metadata = (await read({ turn_id: turnId })).turns[0];
    expect(metadata.revision).toBeGreaterThan(first.revision);
    expect(metadata.text_revision).toBe(first.text_revision);
    expect(metadata.tools_revision).toBe(first.tools_revision);
    hub.store.updateTurn(turnId, "other text", "succeeded");
    const content = (await read({ turn_id: turnId })).turns[0];
    expect(content.text_revision).toBeGreaterThan(metadata.text_revision);
    expect(content.tools_revision).toBe(metadata.tools_revision);
    hub.store.putStep(turnId, {
      stepId: "changing-step",
      toolName: "Read",
      kind: "read",
      status: "ok",
      outputFull: "same prefix ".repeat(100) + "new tail",
    });
    const changed = (await read({ turn_id: turnId })).turns[0];
    expect(changed.tools_revision).toBeGreaterThan(content.tools_revision);
    expect(changed.text_revision).toBe(content.text_revision);
    expect(changed.toolSteps[0].revision).not.toBe(first.toolSteps[0].revision);
    expect(changed.toolSteps[0].outputPreview).toBe(first.toolSteps[0].outputPreview);
  });
  it("lists only open tabs and keeps closed history out of the paged tab listing", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 35; index++) ids.push(session(`OPEN-${index}`).sessionId);
    const hidden = session("HIDDEN-HISTORY");
    hub.store.run("UPDATE sessions SET is_tab_open=0 WHERE session_id=?", hidden.sessionId);
    const found: string[] = [];
    let offset = 0;
    do {
      const page = await read({ detail_level: "overview", session_offset: offset });
      expect(page.open_session_count).toBe(35);
      found.push(...page.sessions.map((session: any) => session.sessionId));
      offset = page.next_session_offset;
    } while (offset !== null);
    expect(new Set(found)).toEqual(new Set(ids));
    expect(found).toHaveLength(ids.length);
  });
});
