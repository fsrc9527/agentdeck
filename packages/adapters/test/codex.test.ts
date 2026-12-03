import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAdapter } from "../src/codex/index.js";
import { WarmPool } from "../src/warm-pool.js";
import type { AdapterTurnRequest } from "../src/types.js";

const root = await realpath(tmpdir()),
  directories: string[] = [],
  adapters: CodexAdapter[] = [];
afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) {
    expect(dirname(await realpath(directory))).toBe(root);
    await rm(directory, { recursive: true, force: true });
  }
});
async function fixture() {
  const directory = await mkdtemp(join(root, "agentdeck-codex-rpc-"));
  directories.push(directory);
  const home = join(directory, "native");
  await mkdir(home);
  await copyFile(
    fileURLToPath(new URL("./fixtures/codex-app-server.mjs", import.meta.url)),
    join(directory, "app-server"),
  );
  vi.stubEnv("AGENTDECK_CODEX_PATH", process.execPath);
  vi.stubEnv("CODEX_HOME", home);
  const adapter = new CodexAdapter(new WarmPool(60000));
  adapters.push(adapter);
  const req: AdapterTurnRequest = {
    runId: "one",
    instanceId: "agent",
    sessionId: "tab",
    externalSessionId: null,
    cwd: directory,
    prompt: "FIRST",
    model: "fixture/a",
    effort: "low",
    edit: false,
    profile: "default",
    nativeOverrides: {},
    signal: new AbortController().signal,
  };
  const events = async () =>
    (await readFile(join(directory, "rpc.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { directory, home, adapter, req, events };
}
const pid = (answer: string) => Number(/pid=(\d+)/.exec(answer)![1]);
async function gone(id: number) {
  await expect
    .poll(
      () => {
        try {
          process.kill(id, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000 },
    )
    .toBe(true);
}
describe("Codex app-server worker lifetime", () => {
  it("initializes once, resumes in one process and isolates replay and foreign notifications", async () => {
    const f = await fixture(),
      first = await f.adapter.startTurn(f.req, () => {});
    const second = await f.adapter.startTurn(
      {
        ...f.req,
        runId: "two",
        externalSessionId: first.externalSessionId,
        prompt: "SECOND",
        model: "fixture/b",
        effort: "high",
      },
      () => {},
    );
    expect(pid(second.answer)).toBe(pid(first.answer));
    expect(second.answer).toContain("model=fixture/b");
    expect(second.answer).not.toMatch(/REPLAY|FOREIGN|FIRST/);
    expect(f.adapter.workerMetrics()).toMatchObject({ started: 1, reused: 1, active: 0, idle: 1 });
    expect((await f.events()).filter((event) => event.method === "initialize")).toHaveLength(1);
    await writeFile(join(f.home, "config.toml"), 'model_provider = "changed"\n');
    const changed = await f.adapter.startTurn(
      { ...f.req, runId: "three", externalSessionId: first.externalSessionId },
      () => {},
    );
    expect(pid(changed.answer)).not.toBe(pid(first.answer));
    await gone(pid(first.answer));
    await f.adapter.closeSession(f.req.instanceId, f.req.sessionId);
    await gone(pid(changed.answer));
  });
  it("recovers from an idle process crash and retires workers with per-turn MCP credentials", async () => {
    const f = await fixture(),
      first = await f.adapter.startTurn(f.req, () => {});
    process.kill(pid(first.answer), "SIGKILL");
    await gone(pid(first.answer));
    const recovered = await f.adapter.startTurn(
      { ...f.req, runId: "two", externalSessionId: first.externalSessionId },
      () => {},
    );
    expect(pid(recovered.answer)).not.toBe(pid(first.answer));
    const authorized = await f.adapter.startTurn(
      {
        ...f.req,
        runId: "three",
        externalSessionId: first.externalSessionId,
        hub: {
          instanceId: "agent",
          token: "fixture-token",
          runtimeFile: "fixture-runtime",
          nodePath: process.execPath,
          shimPath: "fixture-shim",
        },
      },
      () => {},
    );
    await gone(pid(recovered.answer));
    await gone(pid(authorized.answer));
    expect(f.adapter.workerMetrics()).toMatchObject({ active: 0, idle: 0 });
  });
  it("interrupts an active turn and removes its process from the pool", async () => {
    const f = await fixture(),
      controller = new AbortController(),
      started = Promise.withResolvers<void>();
    const running = f.adapter.startTurn({ ...f.req, prompt: "SLOW", signal: controller.signal }, (event) => {
      if (event.type === "text" && event.text === "STARTED") started.resolve();
    });
    const rejected = expect(running).rejects.toThrow();
    await started.promise;
    controller.abort(new Error("User stopped the turn"));
    await rejected;
    const processId = (await f.events()).find((event) => event.method === "turn/start")!.pid;
    await gone(processId);
    expect(f.adapter.workerMetrics()).toMatchObject({ active: 0, idle: 0 });
  });
});
