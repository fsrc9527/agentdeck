import { mkdtemp, realpath, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpAdapter, WarmPool } from "@agentdeck/adapters/acp";
import { Hub, humanIdentity } from "../src/hub.js";
import { Store } from "../src/db/store.js";
import { type AdapterTurnRequest, AdapterRegistry } from "@agentdeck/adapters";

const root = await realpath(tmpdir()),
  directories: string[] = [],
  adapters: AcpAdapter[] = [];
afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  for (const directory of directories.splice(0)) {
    expect(dirname(await realpath(directory))).toBe(root);
    await rm(directory, { recursive: true, force: true });
  }
});
async function fixture(ttl = 60000, releaseSessionOnIdle = false, stubbornStop = false) {
  const directory = await mkdtemp(join(root, "agentdeck-acp-test-"));
  directories.push(directory);
  const log = join(directory, "protocol.jsonl"),
    pool = new WarmPool(ttl);
  const adapter = new AcpAdapter(
    {
      agentType: "acp-fixture",
      find: async () => process.execPath,
      args: [fileURLToPath(new URL("./fixtures/acp-agent.mjs", import.meta.url)), log],
      effortId: "effort",
      supportsPermissionChange: true,
      releaseSessionOnIdle,
      env: (edit) => ({
        ...process.env,
        FIXTURE_EDIT: String(edit),
        FIXTURE_STRICT_SESSION: String(releaseSessionOnIdle),
        FIXTURE_STUBBORN_STOP: String(stubbornStop),
      }),
      decodeModel: (value) => value,
    },
    pool,
  );
  adapters.push(adapter);
  const req: AdapterTurnRequest = {
    runId: "one",
    instanceId: "agent",
    sessionId: "tab",
    externalSessionId: null,
    cwd: directory,
    prompt: "FIRST",
    model: "fixture/first",
    effort: "low",
    edit: false,
    profile: "default",
    nativeOverrides: {},
    signal: new AbortController().signal,
  };
  const events = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { directory, adapter, pool, req, events };
}
const pid = (answer: string) => Number(/pid=(\d+)/.exec(answer)![1]);
async function gone(processId: number) {
  await expect
    .poll(
      () => {
        try {
          process.kill(processId, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000 },
    )
    .toBe(true);
}
describe("Persistent ACP worker sessions", () => {
  it("reuses the process, resumes context, changes model/effort and filters replayed or foreign messages", async () => {
    const f = await fixture(),
      first = await f.adapter.startTurn(f.req, () => {});
    const second = await f.adapter.startTurn(
      {
        ...f.req,
        runId: "two",
        externalSessionId: first.externalSessionId,
        prompt: "SECOND",
        model: "fixture/second",
        effort: "high",
      },
      () => {},
    );
    expect(pid(second.answer)).toBe(pid(first.answer));
    expect(second).toMatchObject({
      model: "fixture/second",
      effort: "high",
      externalSessionId: first.externalSessionId,
    });
    expect(second.answer).not.toMatch(/REPLAY|FOREIGN|FIRST/);
    expect(f.adapter.workerMetrics()).toMatchObject({ active: 0, idle: 1 });
    const log = await f.events();
    expect(log.filter((event) => event.method === "initialize")).toHaveLength(1);
    expect(
      log.filter((event) => event.method === "session/resume" || event.method === "session/load"),
    ).toHaveLength(1);
    await f.adapter.closeSession(f.req.instanceId, f.req.sessionId);
    await gone(pid(first.answer));
    expect(f.adapter.workerMetrics().idle).toBe(0);
  });
  it("restarts for changed permissions and retires processes carrying task-scoped MCP credentials", async () => {
    const f = await fixture(),
      first = await f.adapter.startTurn(f.req, () => {});
    const edit = await f.adapter.startTurn(
      { ...f.req, runId: "edit", externalSessionId: first.externalSessionId, edit: true, prompt: "EDIT" },
      () => {},
    );
    expect(pid(edit.answer)).not.toBe(pid(first.answer));
    expect(edit.answer).toContain("edit=true");
    await gone(pid(first.answer));
    const master = await f.adapter.startTurn(
      {
        ...f.req,
        runId: "master",
        externalSessionId: first.externalSessionId,
        hub: {
          instanceId: f.req.instanceId,
          token: "fixture-token",
          runtimeFile: "fixture-runtime",
          nodePath: process.execPath,
          shimPath: "fixture-shim",
        },
      },
      () => {},
    );
    await gone(pid(master.answer));
    expect(f.adapter.workerMetrics().idle).toBe(0);
  });
  it("expires real idle processes and never retains an interrupted prompt", async () => {
    const f = await fixture(25),
      first = await f.adapter.startTurn(f.req, () => {});
    await gone(pid(first.answer));
    const controller = new AbortController(),
      started = Promise.withResolvers<void>();
    const running = f.adapter.startTurn(
      {
        ...f.req,
        runId: "slow",
        externalSessionId: first.externalSessionId,
        prompt: "SLOW",
        signal: controller.signal,
      },
      (event) => {
        if (event.type === "text" && event.text === "STARTED") started.resolve();
      },
    );
    const rejected = expect(running).rejects.toThrow();
    await started.promise;
    controller.abort(new Error("User stopped the prompt"));
    await rejected;
    expect(f.adapter.workerMetrics()).toMatchObject({ active: 0, idle: 0 });
    const slow = (await f.events()).findLast((event) => event.method === "session/prompt")!;
    await gone(slow.pid);
  });
  it("releases a persisted Agent scope between turns while keeping its protocol process warm", async () => {
    const f = await fixture(60000, true),
      first = await f.adapter.startTurn(f.req, () => {});
    const second = await f.adapter.startTurn(
      { ...f.req, runId: "two", externalSessionId: first.externalSessionId, prompt: "SECOND" },
      () => {},
    );
    expect(pid(second.answer)).toBe(pid(first.answer));
    expect(second.answer).not.toContain("REPLAY");
    const log = await f.events();
    expect(log.filter((event) => event.method === "session/close")).toHaveLength(2);
    expect(log.filter((event) => event.method === "initialize")).toHaveLength(1);
    await f.adapter.closeInstance(f.req.instanceId);
    await gone(pid(first.answer));
  });
  it("stops an uncooperative native process within two seconds and retires its worker", async () => {
    const f = await fixture(60000, false, true),
      controller = new AbortController(),
      started = Promise.withResolvers<void>();
    const running = f.adapter.startTurn({ ...f.req, prompt: "SLOW", signal: controller.signal }, (event) => {
      if (event.type === "text" && event.text === "STARTED") started.resolve();
    });
    const rejected = expect(running).rejects.toThrow();
    await started.promise;
    const before = performance.now();
    controller.abort(new Error("User stopped the uncooperative process"));
    await rejected;
    expect(performance.now() - before).toBeLessThan(2000);
    const slow = (await f.events()).findLast((event) => event.method === "session/prompt")!;
    await gone(slow.pid);
    expect(f.adapter.workerMetrics()).toMatchObject({ active: 0, idle: 0, closing: 0 });
  });
  it("replaces an idle process that has exited before its stream-close event arrives", async () => {
    const f = await fixture(),
      first = await f.adapter.startTurn(f.req, () => {});
    process.kill(pid(first.answer), "SIGKILL");
    await gone(pid(first.answer));
    const resumed = await f.adapter.startTurn(
      { ...f.req, runId: "two", externalSessionId: first.externalSessionId },
      () => {},
    );
    expect(pid(resumed.answer)).not.toBe(pid(first.answer));
    expect(f.adapter.workerMetrics()).toMatchObject({ started: 2, reused: 0, idle: 1 });
  });
  it("closes idle workers through the Hub's tab and instance actions while retaining the saved session", async () => {
    const f = await fixture(),
      hub = new Hub(new Store(":memory:"), new AdapterRegistry([f.adapter]));
    try {
      const target = await hub.open({ agentType: f.adapter.agentType, cwd: f.directory });
      const task = await hub.call(
        "hub_dispatch",
        { instance_id: target.instanceId, prompt: "FIRST", wait_mode: "sync" },
        humanIdentity,
      );
      expect(task.status).toBe("succeeded");
      expect(f.adapter.workerMetrics().idle).toBe(1);
      await hub.admin("close_tab", { sessionId: task.target_session_id });
      await gone(pid(task.answer));
      expect(hub.store.session(task.target_session_id)?.isTabOpen).toBe(false);
      const continued = await hub.call(
        "hub_dispatch",
        {
          instance_id: target.instanceId,
          prompt: "SECOND",
          target: { strategy: "resume_session", session_id: task.target_session_id },
          wait_mode: "sync",
        },
        humanIdentity,
      );
      expect(continued.status).toBe("succeeded");
      expect(continued.target_session_id).toBe(task.target_session_id);
      expect(pid(continued.answer)).not.toBe(pid(task.answer));
      await hub.close(target.instanceId);
      await gone(pid(continued.answer));
      expect(f.adapter.workerMetrics().idle).toBe(0);
      expect(hub.store.session(task.target_session_id)).toBeDefined();
    } finally {
      await hub.dispose();
    }
  });
});
