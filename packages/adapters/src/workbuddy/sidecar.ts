import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HubError } from "@agentdeck/protocol";
import { createProcessJob } from "@agentdeck/win-dock/job";
import { discoverDesktops, matchesDesktop } from "@agentdeck/win-dock/catalog";
import { executable, findExecutable } from "../process.js";
import type { AdapterTurnRequest, HubMcpConnectionInfo } from "../types.js";

export const configDirectory = join(homedir(), ".workbuddy");
const instance = createHash("sha1").update(configDirectory).digest("hex").slice(0, 12);
interface SidecarIdentity {
  pid: number;
  version: number;
  token: string;
  pipe: string;
}

export async function findWorkBuddy() {
  if (process.platform !== "win32") return undefined;
  const path =
    process.env.AGENTDECK_WORKBUDDY_PATH ??
    findExecutable("workbuddy", ["WorkBuddy.exe", "WorkBuddy-app.exe"]) ??
    (await discoverDesktops()).find((desktop) => desktop.agentType === "workbuddy")?.executablePath;
  if (!executable(path) || !matchesDesktop("workbuddy", path)) return undefined;
  const root = dirname(realpathSync(path));
  const candidates = [path];
  try {
    const versionsRoot = join(root, "versions");
    const versions = readdirSync(versionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(entry.name))
      .map((entry) => entry.name);
    versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
    const record = join(root, "activation.record");
    const active =
      existsSync(record) &&
      readFileSync(record, "utf8")
        .split(/\r?\n/)
        .find((value) => versions.includes(value));
    for (const version of new Set([active, ...versions]))
      if (version) {
        candidates.push(join(versionsRoot, version, "WorkBuddy-app.exe"));
      }
  } catch {
    /* Older installations have their runtime alongside WorkBuddy.exe. */
  }
  for (const path of candidates.filter(executable)) {
    const command = realpathSync(path);
    const bundle = join(dirname(command), "resources", "app.asar.unpacked", "cli");
    const cli = join(bundle, "bin", "codebuddy");
    if (lstatSync(cli, { throwIfNoEntry: false })?.isFile())
      return { command, cli, product: join(bundle, "product.json") };
  }
}

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function sidecarIdentity(): SidecarIdentity {
  const file = join(process.env.AGENTDECK_WORKBUDDY_TEMP || tmpdir(), "wb", instance, "sidecar.pid");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  let identity: any;
  if (stat?.isFile() && stat.size <= 4096) {
    try {
      identity = JSON.parse(readFileSync(file, "utf8"));
    } catch {}
  }
  if (Number.isSafeInteger(identity?.pid) && identity.pid > 0 && running(identity.pid)) {
    if (
      identity.version !== 6 ||
      !/^[a-f0-9]{8}$/.test(identity.controlPipeUuid ?? "") ||
      typeof identity.token !== "string" ||
      !identity.token
    )
      throw new HubError(
        "SIDECAR_VERSION_UNSUPPORTED",
        "The WorkBuddy sidecar protocol changed.",
        "Update the WorkBuddy adapter for the installed version.",
      );
    return {
      pid: identity.pid,
      version: identity.version,
      token: identity.token,
      pipe: `\\\\.\\pipe\\workbuddy-${instance}-sidecar-control-${identity.controlPipeUuid}`,
    };
  }
  throw new HubError(
    "SIDECAR_NOT_RUNNING",
    "WorkBuddy's local session service is unavailable.",
    "Launch WorkBuddy from AgentDeck, sign in and complete a local task, then refresh capabilities.",
  );
}

function pipeChannel(pipe: string) {
  const socket = createConnection(pipe).setEncoding("utf8");
  const pending = new Map<number, { finish: (error?: Error, result?: any) => void }>();
  let nextId = 0;
  let buffer = "";
  const close = (error = new Error("The WorkBuddy sidecar disconnected.")) => {
    for (const request of pending.values()) request.finish(error);
    socket.destroy();
  };
  socket.on("error", close);
  socket.once("close", () => close());
  socket.on("data", (data) => {
    buffer += data;
    if (buffer.length > 1000000) {
      close(new Error("The sidecar reply is too large."));
      return;
    }
    try {
      for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.jsonrpc === "2.0" && !message.method)
          pending
            .get(message.id)
            ?.finish(
              message.error ? new Error("The WorkBuddy sidecar rejected the request.") : undefined,
              message.result,
            );
      }
    } catch {
      close(new Error("The sidecar returned invalid JSON."));
    }
  });
  return {
    close,
    get closed() {
      return socket.destroyed;
    },
    request(method: string, params?: unknown, signal?: AbortSignal, timeout = 5000): Promise<any> {
      return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        if (socket.destroyed) throw new Error("The WorkBuddy sidecar connection is closed.");
        const id = ++nextId;
        const finish = (error?: Error, result?: any) => {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          if (error) reject(error);
          else resolve(result);
        };
        const abort = () => finish(signal?.reason);
        const timer = setTimeout(() => finish(new Error(`WorkBuddy ${method} timed out.`)), timeout);
        pending.set(id, { finish });
        signal?.addEventListener("abort", abort, { once: true });
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (error) => {
          if (error) finish(error);
        });
      });
    },
  };
}

async function connect(identity: SidecarIdentity, signal?: AbortSignal) {
  const channel = pipeChannel(identity.pipe);
  try {
    const ping = await channel.request("sidecar.ping", undefined, signal);
    if (ping.pid !== identity.pid || ping.version !== identity.version || ping.token !== identity.token)
      throw new Error("The WorkBuddy sidecar identity did not match its discovery file.");
    return channel;
  } catch (error) {
    channel.close();
    throw error;
  }
}

function mcpConfiguration(hub?: HubMcpConnectionInfo) {
  if (!hub) return [];
  return [
    "--mcp-config",
    JSON.stringify({
      mcpServers: {
        agent_hub: {
          command: hub.nodePath,
          args: [hub.shimPath],
          env: {
            AGENTDECK_RUNTIME_FILE: hub.runtimeFile,
            AGENTDECK_INSTANCE_ID: hub.instanceId,
            AGENTDECK_TOKEN: hub.token,
            ELECTRON_RUN_AS_NODE: "1",
          },
        },
      },
    }),
  ];
}

export async function startWorkBuddy(
  request: Pick<AdapterTurnRequest, "runId" | "cwd" | "edit" | "model" | "effort" | "signal" | "hub">,
) {
  const installation = await findWorkBuddy();
  if (!installation)
    throw new HubError(
      "CLI_NOT_FOUND",
      "Install WorkBuddy or set AGENTDECK_WORKBUDDY_PATH to WorkBuddy.exe.",
    );
  const identity = sidecarIdentity();
  const sessionId = "agentdeck-" + request.runId;
  const password = randomBytes(32).toString("hex");
  const tools = ["Read", "Grep", "Glob", ...(request.edit ? ["Edit", "Write"] : [])];
  const denied = [
    "Bash",
    "PowerShell",
    "Agent",
    "Task",
    "Skill",
    "WebFetch",
    "WebSearch",
    ...(!request.hub ? ["mcp__*"] : []),
    ...(!request.edit ? ["Edit", "Write", "MultiEdit", "NotebookEdit"] : []),
  ];
  const args = [
    installation.cli,
    "--serve",
    "--setting-sources",
    "user",
    "--settings",
    JSON.stringify({ disableAllHooks: true, sandbox: { allowUnsandboxedCommands: false } }),
    "--permission-mode",
    request.edit ? "acceptEdits" : "plan",
    "--tools",
    tools.join(","),
    "--allowedTools",
    [...tools, ...(request.hub ? ["mcp__agent_hub__*"] : [])].join(","),
    "--disallowedTools",
    denied.join(","),
    "--strict-mcp-config",
    ...mcpConfiguration(request.hub),
    ...(request.model ? ["--model", request.model] : []),
    ...(request.effort ? ["--effort", request.effort] : []),
  ];
  const env = {
    ELECTRON_RUN_AS_NODE: "1",
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
    CODEBUDDY_CONFIG_DIR: configDirectory,
    WORKBUDDY_CONFIG_DIR: configDirectory,
    WORKBUDDY_DATA_FOLDER_NAME: ".workbuddy",
    DISABLE_AUTOUPDATER: "1",
    CODEBUDDY_DISABLE_IDE: "1",
    CODEBUDDY_DISABLE_CRON: "1",
    CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CODEBUDDY_DISABLE_PRODUCT_CACHE: "1",
    CODEBUDDY_API_KEY_HELPER_DISABLED: "1",
    CODEBUDDY_GATEWAY_AUTH: "password",
    CODEBUDDY_GATEWAY_PASSWORD: password,
    CODEBUDDY_GATEWAY_DISABLE_API_DOCS: "1",
    ...(existsSync(installation.product) ? { ACC_PRODUCT_CONFIG_PATH: installation.product } : {}),
  };
  let channel = await connect(identity, request.signal);
  const job = createProcessJob();
  let worker: any;
  let requested = false;
  let stopping: Promise<void> | undefined;
  const close = () =>
    (stopping ??= (async () => {
      try {
        if (!requested || (worker?.pid && !running(worker.pid))) return;
        if (channel.closed) channel = await connect(identity);
        const result = await channel.request("session.kill", {
          sessionId,
          ...(worker ? { expectedRuntimeId: worker.runtimeId } : {}),
        });
        if (result?.ok !== true) throw new Error("WorkBuddy did not confirm session.kill.");
        job.close();
        for (let attempt = 0; worker?.pid && running(worker.pid) && attempt < 25; attempt++) await delay(100);
        if (worker?.pid && running(worker.pid)) throw new Error("The WorkBuddy worker did not exit.");
      } finally {
        job.close();
        channel.close();
      }
    })());
  try {
    request.signal.throwIfAborted();
    requested = true;
    worker = await channel.request(
      "session.create",
      { sessionId, command: installation.command, args, cwd: request.cwd, env, port: 0 },
      request.signal,
      45000,
    );
    if (
      worker.sessionId !== sessionId ||
      typeof worker.runtimeId !== "string" ||
      !Number.isSafeInteger(worker.pid) ||
      worker.pid <= 0
    )
      throw new Error("WorkBuddy returned an invalid worker identity.");
    if (
      !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/api\/v1\/acp$/.test(worker.acpEndpoint ?? "") ||
      Number(new URL(worker.acpEndpoint).port) > 65535
    )
      throw new Error("WorkBuddy returned an invalid ACP endpoint.");
    job.assign(worker.pid);
    return {
      endpoint: worker.acpEndpoint as string,
      password,
      close,
      force: async () => {
        job.close();
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
