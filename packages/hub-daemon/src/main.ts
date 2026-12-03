import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockRegistry, createNativeRegistry } from "@agentdeck/adapters";
import { createProcessJob } from "@agentdeck/win-dock/job";
import { Store } from "./db/store.js";
import { Hub } from "./hub.js";
import { startServer } from "./server.js";
import { writePrivateFile } from "./private-file.js";
import { isRunningHub } from "./runtime-health.js";

function argument(name: string) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}
// Keep this handle alive until process exit. Windows then terminates descendants
// even if the Hub is killed before its normal shutdown handlers can run.
const lifetimeJob = createProcessJob();
lifetimeJob.assign(process.pid);
const dataDirectory = resolve(
  argument("--data-dir") ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "AgentDeck"),
);
const runtimeFile = join(dataDirectory, "runtime.json");
mkdirSync(dataDirectory, { recursive: true });
try {
  const previous = JSON.parse(readFileSync(runtimeFile, "utf8"));
  if (await isRunningHub(previous)) throw new Error("An AgentDeck Hub is already using this data directory.");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
}

const store = new Store(join(dataDirectory, "hub.sqlite"));
store.recover();
const registry = process.argv.includes("--mock")
  ? createMockRegistry(Number(process.env.AGENTDECK_MOCK_DELAY_MS ?? 120))
  : createNativeRegistry();
const hub = new Hub(store, registry, {
  hubConfig: {
    runtimeFile,
    shimPath: argument("--shim") ?? join(dirname(fileURLToPath(import.meta.url)), "agent-hub-mcp.mjs"),
    nodePath: process.execPath,
  },
  nativeSetup: { directory: dataDirectory, home: process.env.AGENTDECK_NATIVE_CONFIG_HOME },
  worktreeDirectory: join(dataDirectory, "worktrees"),
});
const server = await startServer(hub, { port: Number(argument("--port") ?? 0) });
writePrivateFile(
  runtimeFile,
  JSON.stringify({ url: server.url, adminToken: server.adminToken, pid: process.pid, version: "0.1.0" }),
);
process.stdout.write(JSON.stringify({ type: "ready", url: server.url, runtimeFile }) + "\n");
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await server.close();
  try {
    if (JSON.parse(readFileSync(runtimeFile, "utf8")).pid === process.pid) rmSync(runtimeFile);
  } catch {}
};
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    void shutdown().then(() => process.exit(0));
  });
const parentPort = (
  process as NodeJS.Process & {
    parentPort?: {
      on: (event: string, callback: (message: { data: unknown }) => void) => void;
      postMessage: (message: unknown) => void;
    };
  }
).parentPort;
function control(message: unknown) {
  if (message === "shutdown") {
    void shutdown().then(() => process.exit(0));
    return;
  }
  if (
    message &&
    typeof message === "object" &&
    "type" in message &&
    message.type === "diagnostics" &&
    "id" in message &&
    typeof message.id === "string" &&
    message.id.length <= 100
  ) {
    if (global.gc) global.gc();
    const workers = Object.fromEntries(
      registry
        .list()
        .flatMap((adapter) => (adapter.workerMetrics ? [[adapter.agentType, adapter.workerMetrics()]] : [])),
    );
    const result = {
      type: "diagnostics",
      id: message.id,
      pid: process.pid,
      memory: process.memoryUsage(),
      resource: process.resourceUsage(),
      history: hub.history.metrics(),
      workers,
    };
    if (process.send) process.send(result);
    else parentPort?.postMessage(result);
  }
}
process.on("message", control);
process.on("disconnect", () => {
  void shutdown().then(() => process.exit(0));
});
parentPort?.on("message", (message) => control(message.data));
