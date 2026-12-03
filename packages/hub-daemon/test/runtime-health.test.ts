import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isRunningHub } from "../src/runtime-health.js";

const temporaryRoot = realpathSync(tmpdir()),
  directories: string[] = [],
  children: ChildProcess[] = [],
  servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, "exit");
    if (child.connected) child.send("shutdown");
    const timer = setTimeout(() => child.kill(), 5000);
    await exited;
    clearTimeout(timer);
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const directory of directories.splice(0)) {
    const target = realpathSync(directory);
    expect(dirname(target)).toBe(temporaryRoot);
    expect(target).toContain("agentdeck-runtime-test-");
    rmSync(target, { recursive: true, force: true });
  }
});
async function health(body: unknown) {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
function directory() {
  const path = mkdtempSync(join(temporaryRoot, "agentdeck-runtime-test-"));
  directories.push(path);
  return path;
}
function start(path: string) {
  const child = fork(resolve("packages/hub-daemon/dist/main.mjs"), ["--data-dir", path, "--mock"], {
    execArgv: [],
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  children.push(child);
  let stderr = "";
  child.stderr!.on("data", (bytes) => {
    stderr += bytes;
  });
  const exit = once(child, "exit");
  const ready = new Promise<void>((done, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Runtime test Hub did not start.")), 10000);
    child.stdout!.on("data", (bytes) => {
      output += bytes;
      if (output.includes('"type":"ready"')) {
        clearTimeout(timer);
        done();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Runtime test Hub exited (${code}): ${stderr}`));
    });
  });
  void ready.catch(() => {});
  return { child, ready, exit, stderr: () => stderr };
}

describe("Runtime identity health", () => {
  it("does not confuse a live non-Hub PID with the Hub, including a denied PID probe", async () => {
    const url = await health({ ok: true, service: "other-application" });
    expect(await isRunningHub({ pid: process.pid, url })).toBe(false);
    const denied = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(new Error("Denied"), { code: "EPERM" });
    });
    expect(await isRunningHub({ pid: process.pid, url })).toBe(false);
    denied.mockRestore();
    expect(await isRunningHub(null)).toBe(false);
    expect(await isRunningHub({ pid: process.pid, url: "https://example.com" })).toBe(false);
  });
  it("accepts a live Hub health response even when the OS denies the PID probe", async () => {
    const url = await health({ ok: true, service: "agent-hub" });
    vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(new Error("Denied"), { code: "EPERM" });
    });
    expect(await isRunningHub({ pid: process.pid, url })).toBe(true);
  });
  it("starts over a stale runtime whose live PID belongs to another application", async () => {
    const data = directory(),
      url = await health({ ok: true, service: "other-application" });
    writeFileSync(join(data, "runtime.json"), JSON.stringify({ pid: process.pid, url }));
    const worker = start(data);
    await worker.ready;
    const current = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
    expect(current.pid).toBe(worker.child.pid);
    expect(await isRunningHub(current)).toBe(true);
  });
  it("refuses a second Hub only after checking the first Hub's real health endpoint", async () => {
    const data = directory(),
      first = start(data);
    await first.ready;
    const original = readFileSync(join(data, "runtime.json")),
      second = start(data);
    const [code] = await second.exit;
    expect(code).toBe(1);
    expect(second.stderr()).toContain("already using this data directory");
    expect(readFileSync(join(data, "runtime.json"))).toEqual(original);
    expect(await isRunningHub(JSON.parse(original.toString()))).toBe(true);
  });
});
