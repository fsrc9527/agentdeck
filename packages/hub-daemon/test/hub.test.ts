import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AdapterRegistry, MockAdapter } from "@agentdeck/adapters";
import { toolSchemas, type HubIdentity } from "@agentdeck/protocol";
import { Store } from "../src/db/store.js";
import { Hub, humanIdentity } from "../src/hub.js";
import { startServer } from "../src/server.js";
import { contained } from "../src/orchestrator/engine.js";

let hub: Hub;
let adapter: MockAdapter;
let identity: HubIdentity;
let first: string;
let second: string;
let closed: string;
const cwd = process.cwd();

beforeEach(async () => {
  adapter = new MockAdapter(120);
  hub = new Hub(new Store(":memory:"), new AdapterRegistry([adapter]), {
    hubConfig: { nodePath: process.execPath, shimPath: "shim.mjs", runtimeFile: "runtime.json" },
  });
  first = (await hub.open({ agentType: "mock", displayName: "Master A", cwd })).instanceId;
  second = (await hub.open({ agentType: "mock", displayName: "Worker B", cwd })).instanceId;
  closed = (await hub.open({ agentType: "mock", displayName: "Closed C", cwd })).instanceId;
  await hub.close(closed);
  hub.setRole(first, "master");
  identity = hub.registry.authenticate(hub.registry.credentials(first));
});
afterEach(async () => {
  if (hub.store.db.isOpen) await hub.dispose();
});

function dispatch(prompt: string, overrides: Record<string, unknown> = {}) {
  return hub.call("hub_dispatch", { instance_id: second, prompt, ...overrides }, identity);
}
async function done(ids: string[]) {
  return (await hub.call("hub_wait_tasks", { task_ids: ids, timeout_seconds: 5 }, identity)).tasks;
}

describe("Active pool and identity gates", () => {
  it("rejects read-only board writes and preserves Master and human authors", async () => {
    const entry = { channel: "team", key: "decision", title: "Decision", content: "MASTER" };
    await hub.call("hub_post_board", entry, identity);
    hub.setRole(second, "read_only");
    const reader = hub.registry.authenticate(hub.registry.credentials(second));
    await expect(
      hub.call("hub_post_board", { ...entry, content: "OVERWRITE" }, reader),
    ).rejects.toMatchObject({ code: "MASTER_REQUIRED" });
    expect((await hub.call("hub_read_board", { channel: "team" }, reader)).entries[0].content).toBe("MASTER");
    const human = await hub.admin("board", { ...entry, key: "human", content: "HUMAN" });
    expect(human.author_instance_id).toBe("human");
    expect((await hub.call("hub_search_context", { query: "HUMAN" }, reader)).hits).toEqual([
      expect.objectContaining({ instance_id: "human", entity_type: "board" }),
    ]);
    expect(
      (await hub.call("hub_search_context", { query: "HUMAN", instance_ids: [second] }, reader)).hits,
    ).toEqual([]);
    await hub.close(first);
    expect(hub.state().board.map((entry) => entry.content)).toEqual(["HUMAN"]);
    await hub.close(second);
    expect(hub.state().agents).toHaveLength(0);
    expect(hub.state().board[0]!.content).toBe("HUMAN");
    expect(
      (await hub.call("hub_read_board", { channel: "team" }, humanIdentity)).entries[0].author_instance_id,
    ).toBe("human");
    expect((await hub.readResource("agent://board/team", humanIdentity)).text).toContain("HUMAN");
    expect((await hub.call("hub_search_context", { query: "HUMAN" }, humanIdentity)).hits).toHaveLength(1);
    const beforeOpen = await hub.admin("board", {
      channel: "other",
      key: "before",
      title: "Before Agents",
      content: "ZERO_AGENTS",
    });
    expect(beforeOpen.author_instance_id).toBe("human");
    expect(hub.store.board([], "team")).toHaveLength(1);
    expect(hub.store.board([], "missing")).toHaveLength(0);
    const reopened = await hub.open({ agentType: "mock", cwd });
    expect(hub.state().board).toHaveLength(2);
    await hub.close(reopened.instanceId);
    expect(hub.state().board).toHaveLength(2);
  });
  it("rejects permission modes the provider cannot enforce before scheduling a task", async () => {
    const catalog = await adapter.discoverCapabilities();
    adapter.discoverCapabilities = async () => catalog;
    catalog.permissionModes = ["edit"];
    await expect(dispatch("REQUIRES_READ_ONLY")).rejects.toMatchObject({ code: "READ_ONLY_UNSUPPORTED" });
    hub.engine.capabilityCache.clear();
    catalog.permissionModes = ["read_only"];
    await expect(dispatch("REQUIRES_EDIT", { edit: true })).rejects.toMatchObject({
      code: "EDIT_UNSUPPORTED",
    });
    expect(hub.store.tasks()).toHaveLength(0);
  });

  it.skipIf(process.platform !== "win32")(
    "keeps unrelated UNC workspaces outside automatic write approval",
    () => {
      expect(contained("\\\\server-a\\share\\project", "\\\\server-b\\share\\project")).toBe(false);
      expect(contained("D:\\project", "E:\\project")).toBe(false);
      expect(contained("D:\\project", "D:\\project\\src")).toBe(true);
    },
  );
  it("only exposes open instances and immediately revokes closed credentials", async () => {
    const result = await hub.call("hub_list_agents", {}, identity);
    expect(result.agents.map((agent: any) => agent.instanceId)).toEqual([first, second]);
    await expect(hub.call("hub_get_snapshot", { instance_id: closed }, identity)).rejects.toMatchObject({
      code: "AGENT_NOT_OPEN",
    });
    await expect(dispatch("Unused", { instance_id: closed })).rejects.toMatchObject({
      code: "AGENT_NOT_OPEN",
    });
    const token = hub.registry.credentials(second);
    await hub.close(second);
    expect(() => hub.registry.authenticate(token)).toThrow();
    await expect(
      hub.call("hub_search_context", { query: "marker", instance_ids: [closed] }, identity),
    ).rejects.toMatchObject({ code: "AGENT_NOT_OPEN" });
  });

  it("enforces Off and Read-Only roles in the service", async () => {
    const worker = hub.registry.authenticate(hub.registry.credentials(second));
    await expect(hub.call("hub_list_agents", {}, worker)).rejects.toMatchObject({ code: "HUB_DISABLED" });
    hub.setRole(second, "read_only");
    expect((await hub.call("hub_list_agents", {}, worker)).agents).toHaveLength(2);
    await expect(
      hub.call("hub_dispatch", { instance_id: first, prompt: "Unused" }, worker),
    ).rejects.toMatchObject({ code: "MASTER_REQUIRED" });
  });

  it("rejects inherited cycles and nested calls at the configured depth", async () => {
    const nested = { ...identity, callChain: [second, first] };
    await expect(
      hub.call("hub_dispatch", { instance_id: first, prompt: "Unused" }, nested),
    ).rejects.toMatchObject({ code: "CALL_CYCLE_DETECTED" });
    await expect(
      hub.call("hub_dispatch", { instance_id: second, prompt: "Unused" }, nested),
    ).rejects.toMatchObject({ code: "CALL_CYCLE_DETECTED" });
    const taskIdentity = { ...identity, taskId: randomUUID() };
    await expect(
      hub.call("hub_dispatch", { instance_id: first, prompt: "Unused" }, taskIdentity),
    ).rejects.toMatchObject({ code: "CALL_CYCLE_DETECTED" });
    const third = (await hub.open({ agentType: "mock", cwd })).instanceId;
    await expect(
      hub.call("hub_dispatch", { instance_id: third, prompt: "Unused" }, nested),
    ).rejects.toMatchObject({ code: "MAX_DEPTH_EXCEEDED" });
  });
});

describe("Same Desktop dispatch", () => {
  it("opens an independent Worker session without bus credentials and follows up in that session", async () => {
    const original = await hub.admin("send", {
      instance_id: first,
      prompt: "MASTER_CONTEXT",
    });
    expect((await done([original.task_id]))[0].status).toBe("succeeded");
    const startTurn = vi.spyOn(adapter, "startTurn");
    const task = await dispatch("WORKER_CONTEXT", { instance_id: first, target: { strategy: "spawn_tab" } });
    expect(task.target_session_id).not.toBe(original.target_session_id);
    expect(task.call_chain).toEqual([first, first]);
    expect(task.depth).toBe(1);
    const [result] = await done([task.task_id]);
    expect(result.status).toBe("succeeded");
    expect(result.answer).toContain("WORKER_CONTEXT");
    expect(result.answer).not.toContain("MASTER_CONTEXT");
    const next = await hub.call(
      "hub_control_task",
      {
        task_id: task.task_id,
        action: "follow_up",
        prompt: "WORKER_FOLLOW_UP",
        wait_mode: "sync",
      },
      identity,
    );
    expect(next.target_session_id).toBe(task.target_session_id);
    expect(next.answer).toContain("WORKER_CONTEXT");
    expect(next.answer).toContain("WORKER_FOLLOW_UP");
    expect(startTurn.mock.calls).toHaveLength(2);
    expect(startTurn.mock.calls.every(([request]) => request.hub === undefined)).toBe(true);
  });

  it("resumes an explicitly chosen idle session and rejects busy or syncing sessions", async () => {
    const existing = await hub.admin("send", {
      instance_id: first,
      prompt: "EXISTING_CONTEXT",
    });
    const original = await hub.admin("send", {
      instance_id: first,
      prompt: "MASTER_CONTEXT",
    });
    const setup = await done([existing.task_id, original.task_id]);
    expect(setup.map((task: { status: string }) => task.status)).toEqual(["succeeded", "succeeded"]);
    expect(existing.target_session_id).not.toBe(original.target_session_id);
    const target = { strategy: "resume_session", session_id: existing.target_session_id };
    const resumed = await dispatch("CONTINUE_EXISTING", { instance_id: first, target, wait_mode: "sync" });
    expect(resumed.target_session_id).toBe(existing.target_session_id);
    expect(resumed.answer).toContain("EXISTING_CONTEXT");
    expect(resumed.answer).not.toContain("MASTER_CONTEXT");

    hub.store.run("UPDATE sessions SET status='running' WHERE session_id=?", existing.target_session_id);
    await expect(dispatch("Unused", { instance_id: first, target })).rejects.toMatchObject({
      code: "SESSION_BUSY",
    });
    hub.store.run("UPDATE sessions SET status='syncing' WHERE session_id=?", existing.target_session_id);
    await expect(dispatch("Unused", { instance_id: first, target })).rejects.toMatchObject({
      code: "HISTORY_SYNCING",
    });
  });

  it("rejects ambiguous active-session dispatch and preserves the Master role requirement", async () => {
    await expect(
      dispatch("Unused", { instance_id: first, target: { strategy: "active_session" } }),
    ).rejects.toMatchObject({ code: "SELF_TARGET_AMBIGUOUS" });
    hub.setRole(first, "read_only");
    await expect(dispatch("Unused", { instance_id: first })).rejects.toMatchObject({
      code: "MASTER_REQUIRED",
    });
    expect(hub.store.tasks()).toHaveLength(0);
  });
});

describe("Scheduling and durable conversations", () => {
  it("chooses semantic quick and deep efforts from an unordered provider catalog", async () => {
    const catalog = await adapter.discoverCapabilities();
    catalog.models[0]!.efforts = ["high", "max", "low", "default"];
    adapter.discoverCapabilities = async () => catalog;
    const quick = await dispatch("QUICK_PROFILE", { execution_profile: "quick", wait_mode: "sync" });
    const deep = await dispatch("DEEP_PROFILE", { execution_profile: "deep", wait_mode: "sync" });
    expect(quick.resolved_effort).toBe("low");
    expect(deep.resolved_effort).toBe("max");
  });
  it("executes read-only work concurrently in isolated sessions and preserves a follow-up", async () => {
    const one = await dispatch("ALPHA_CONTEXT");
    const two = await dispatch("BETA_CONTEXT");
    const results = await done([one.task_id, two.task_id]);
    expect(adapter.maxConcurrent).toBe(2);
    expect(results.map((task: any) => task.status)).toEqual(["succeeded", "succeeded"]);
    expect(one.target_session_id).not.toBe(two.target_session_id);
    expect(results[0].answer).not.toContain("BETA_CONTEXT");
    const next = await hub.call(
      "hub_control_task",
      {
        task_id: one.task_id,
        action: "follow_up",
        prompt: "NEXT_CONTEXT",
        effort: "high",
        wait_mode: "sync",
      },
      identity,
    );
    expect(next.target_session_id).toBe(one.target_session_id);
    expect(next.answer).toContain("ALPHA_CONTEXT");
    expect(next.answer).not.toContain("BETA_CONTEXT");
    expect(next.resolved_effort).toBe("high");
  });

  it("follows up after native history imports another spelling of the same workspace", async () => {
    const firstTurn = await dispatch("SHARED_WORKSPACE", { wait_mode: "sync" });
    const importedCwd = firstTurn.cwd.replaceAll("\\", "/") + "/.";
    hub.store.run("UPDATE sessions SET cwd=? WHERE session_id=?", importedCwd, firstTurn.target_session_id);
    const next = await hub.call(
      "hub_control_task",
      {
        task_id: firstTurn.task_id,
        action: "follow_up",
        prompt: "CONTINUE_WORKSPACE",
        wait_mode: "sync",
      },
      identity,
    );
    expect(next.status).toBe("succeeded");
    expect(next.target_session_id).toBe(firstTurn.target_session_id);
    expect(next.answer).toContain("SHARED_WORKSPACE");
    expect(next.cwd).toBe(firstTurn.cwd);
  });

  it("requires approval and serializes approved writes across the same project", async () => {
    const one = await dispatch("WRITE_ONE", { edit: true });
    const two = await dispatch("WRITE_TWO", { edit: true });
    expect(one.status).toBe("waiting_approval");
    expect(two.status).toBe("waiting_approval");
    expect(adapter.running.size).toBe(0);
    hub.engine.approve(one.task_id, "once");
    hub.engine.approve(two.task_id, "once");
    expect(hub.store.task(two.task_id)?.status).toBe("queued");
    const results = await done([one.task_id, two.task_id]);
    expect(results.map((task: any) => task.status)).toEqual(["succeeded", "succeeded"]);
    expect(adapter.maxConcurrent).toBe(1);
    expect(hub.store.task(one.task_id)?.finished_at! <= hub.store.task(two.task_id)?.started_at!).toBe(true);
  });

  it("inherits effort, validates explicit switches, and applies the new model default", async () => {
    const one = await dispatch("EFFORT_CONTEXT", { effort: "low", wait_mode: "sync" });
    await expect(
      hub.call(
        "hub_control_task",
        { task_id: one.task_id, action: "follow_up", prompt: "Unused", model: "mock/deep", effort: "low" },
        identity,
      ),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_EFFORT" });
    expect(hub.store.session(one.target_session_id)?.currentModel).toBe("mock/fast");
    const two = await hub.call(
      "hub_control_task",
      { task_id: one.task_id, action: "follow_up", prompt: "SWITCH", model: "mock/deep", wait_mode: "sync" },
      identity,
    );
    expect(two.resolved_effort).toBe("medium");
    const three = await hub.call(
      "hub_control_task",
      { task_id: two.task_id, action: "follow_up", prompt: "INHERIT", wait_mode: "sync" },
      identity,
    );
    expect(three.resolved_model).toBe("mock/deep");
    expect(three.resolved_effort).toBe("medium");
    await expect(dispatch("Unused", { native_overrides: { slash_command: "/goal" } })).rejects.toMatchObject({
      code: "UNSUPPORTED_NATIVE_COMMAND",
    });
  });

  it("cancels running and queued work when an Agent closes", async () => {
    const one = await dispatch("CANCEL_ME");
    const two = await dispatch("WAITING", { edit: true });
    await hub.close(second);
    expect(hub.store.task(one.task_id)).toMatchObject({ status: "cancelled", error: "agent_closed" });
    expect(hub.store.task(two.task_id)).toMatchObject({ status: "cancelled", error: "agent_closed" });
    expect(adapter.running.size).toBe(0);
  });

  it("supports caller cancellation and same-session recovery", async () => {
    const one = await dispatch("INTERRUPTED");
    const cancelled = await hub.call(
      "hub_control_task",
      { task_id: one.task_id, action: "cancel" },
      identity,
    );
    expect(cancelled.status).toBe("cancelled");
    const next = await hub.call(
      "hub_control_task",
      { task_id: one.task_id, action: "follow_up", prompt: "RESUMED", wait_mode: "sync" },
      identity,
    );
    expect(next.status).toBe("succeeded");
    expect(next.target_session_id).toBe(one.target_session_id);
    expect(hub.store.turns(one.target_session_id, undefined, 30)).toHaveLength(4);
  });

  it("keeps work alive after an observation timeout", async () => {
    const task = await dispatch("KEEP_RUNNING");
    const pending = await hub.call(
      "hub_wait_tasks",
      { task_ids: [task.task_id], timeout_seconds: 0 },
      identity,
    );
    expect(pending.tasks[0].status).toBe("running");
    expect((await done([task.task_id]))[0].status).toBe("succeeded");
  });
});

describe("Document projection and redaction", () => {
  it("stops every queued and running task when closing an Agent beyond the recent-history view limit", async () => {
    adapter = new MockAdapter(20000);
    await hub.dispose();
    hub = new Hub(new Store(":memory:"), new AdapterRegistry([adapter]));
    first = (await hub.open({ agentType: "mock", cwd })).instanceId;
    second = (await hub.open({ agentType: "mock", cwd })).instanceId;
    hub.setRole(first, "master");
    identity = hub.registry.authenticate(hub.registry.credentials(first));
    const tasks = [];
    for (let index = 0; index < 320; index++) tasks.push(await dispatch("QUEUED-" + index));
    expect(hub.store.pendingTaskIds()).toHaveLength(320);
    expect(hub.state().tasks).toHaveLength(60);
    expect(
      hub.state().tasks.some((task) => task.task_id === tasks[0].task_id && task.status === "running"),
    ).toBe(true);
    await hub.close(second);
    expect(hub.store.pendingTaskIds()).toHaveLength(0);
    expect(hub.engine.live.size).toBe(0);
    expect(adapter.running.size).toBe(0);
    expect(
      hub.store.get("SELECT COUNT(*) AS total FROM dispatch_tasks WHERE status='cancelled'")!.total,
    ).toBe(320);
  }, 30000);

  it("searches turns and tool outputs while paging and scoping full steps", async () => {
    const task = await dispatch("SEARCHMARKER", { wait_mode: "sync" });
    const hits = await hub.call("hub_search_context", { query: "SEARCHMARKER" }, identity);
    expect(hits.hits.length).toBeGreaterThan(0);
    const page = await hub.call(
      "hub_get_snapshot",
      { instance_id: second, detail_level: "turns", last_n_turns: 1 },
      identity,
    );
    expect(page.has_more).toBe(true);
    expect(page.next_before_turn_index).toBe(2);
    expect(page.turns[0].toolSteps[0].outputFull).toBeUndefined();
    const stepId = page.turns[0].toolSteps[0].stepId;
    const raw = await hub.call(
      "hub_get_snapshot",
      { instance_id: second, detail_level: "raw_step", step_id: stepId },
      identity,
    );
    expect(raw.output).toBe("deterministic fixture output");
    await expect(
      hub.call(
        "hub_get_snapshot",
        { instance_id: first, detail_level: "raw_step", step_id: stepId },
        identity,
      ),
    ).rejects.toMatchObject({ code: "STEP_NOT_FOUND" });
    expect(
      (
        await hub.readResource(
          `agent://${encodeURIComponent(second)}/sessions/${task.target_session_id}`,
          identity,
        )
      ).text,
    ).toContain("SEARCHMARKER");
  });

  it("redacts secrets before database indexing and filters closed authors", async () => {
    const secret = "sk-proj-" + randomUUID().replaceAll("-", "");
    await hub.call(
      "hub_post_board",
      {
        channel: "design",
        key: "result",
        title: "Credential test",
        content: `api_key=${secret} Bearer ${secret}`,
      },
      identity,
    );
    const raw =
      JSON.stringify(hub.store.all("SELECT * FROM blackboard_entries")) +
      JSON.stringify(hub.store.all("SELECT * FROM context_fts"));
    expect(raw).not.toContain(secret);
    expect(raw).toContain("[REDACTED]");
    expect((await hub.call("hub_read_board", { channel: "design" }, identity)).entries).toHaveLength(1);
    hub.setRole(second, "master");
    const worker = hub.registry.authenticate(hub.registry.credentials(second));
    await hub.close(first);
    expect((await hub.call("hub_read_board", {}, worker)).entries).toHaveLength(0);
  });

  it("recovers interrupted persistent work and requires explicitly reopening the active pool", async () => {
    const task = await dispatch("PENDING", { edit: true });
    hub.store.recover();
    expect(hub.store.task(task.task_id)?.status).toBe("disconnected");
    expect(hub.registry.list()).toHaveLength(0);
    expect(hub.store.session(task.target_session_id)).toBeDefined();
  });
});

it("runs all nine tools over HTTP and the zero-dependency stdio shim", async () => {
  const server = await startServer(hub);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "agentdeck-mcp-test-"));
  const token = hub.registry.credentials(first);
  const runtime = join(directory, "runtime.json");
  writeFileSync(runtime, JSON.stringify({ url: server.url }), { mode: 0o600 });
  const client = new Client({ name: "agentdeck-http-test", version: "1.0.0" });
  const shimClient = new Client({ name: "agentdeck-stdio-test", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url + "/mcp"), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    expect((await client.listTools()).tools).toHaveLength(9);
    const available = await client.listResourceTemplates();
    expect(available.resourceTemplates).toHaveLength(5);
    expect((await client.readResource({ uri: "agent://open" })).contents[0]?.text).toContain(first);
    await shimClient.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve("packages/hub-daemon/dist/agent-hub-mcp.mjs")],
        env: {
          PATH: process.env.PATH ?? "",
          AGENTDECK_RUNTIME_FILE: runtime,
          AGENTDECK_TOKEN: token,
          AGENTDECK_INSTANCE_ID: first,
        },
        stderr: "pipe",
      }),
    );
    const tools = await shimClient.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(Object.keys(toolSchemas));
    const result = await shimClient.callTool({
      name: "hub_dispatch",
      arguments: { instance_id: second, prompt: "STDIO_SEARCH_MARKER", wait_mode: "sync" },
    });
    expect(result.isError).not.toBe(true);
    const searched = await shimClient.callTool({
      name: "hub_search_context",
      arguments: { query: "STDIO_SEARCH_MARKER" },
    });
    expect((searched.structuredContent as any).hits.length).toBeGreaterThan(0);
    const forbidden = await shimClient.callTool({
      name: "hub_get_snapshot",
      arguments: { instance_id: closed },
    });
    expect(forbidden.isError).toBe(true);
    expect(forbidden.structuredContent).toMatchObject({ code: "AGENT_NOT_OPEN" });
    const wrong = await fetch(server.url + "/admin/state");
    expect(wrong.status).toBe(401);
    const foreign = await fetch(server.url + "/admin/state", {
      headers: { Authorization: `Bearer ${server.adminToken}`, Origin: "https://foreign.example" },
    });
    expect(foreign.status).toBe(400);
  } finally {
    await client.close();
    await shimClient.close();
    await server.close();
    const target = realpathSync(directory);
    expect(dirname(target)).toBe(realpathSync(tmpdir()));
    expect(target).toContain("agentdeck-mcp-test-");
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  }
});
