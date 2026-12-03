import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { HubError } from "@agentdeck/protocol";
import { createProcessJob } from "@agentdeck/win-dock/job";

export const executeFile = promisify(execFile);

export function executable(path: unknown): path is string {
  if (typeof path !== "string" || !isAbsolute(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findExecutable(type: string, names: string[], hints: unknown[] = []) {
  const override = process.env["AGENTDECK_" + type.toUpperCase().replaceAll("-", "_") + "_PATH"];
  if (override) {
    if (!executable(override))
      throw new HubError("CLI_NOT_FOUND", `The configured ${type} executable does not exist.`);
    return override;
  }
  for (const hint of hints) if (executable(hint)) return hint;
  const directories = [
    ...(process.env.PATH ?? "").split(delimiter).map((directory) => directory.replace(/^"|"$/g, "")),
    join(homedir(), ".local", "bin"),
  ];
  for (const directory of directories.filter(isAbsolute))
    for (const name of names) {
      const path = join(directory, name);
      if (executable(path)) return path;
    }
  return undefined;
}

export function invocation(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  if (process.platform === "win32" && [".cmd", ".bat"].includes(extname(command).toLowerCase())) {
    if (args.some((argument) => !/^[A-Za-z0-9_=./:-]+$/.test(argument)))
      throw new Error("Batch launchers only accept fixed CLI flags.");
    return {
      file: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/v:off", "/c", '""%AGENTDECK_CLI_LAUNCHER%" ' + args.join(" ") + '"'],
      options: {
        cwd,
        env: { ...env, AGENTDECK_CLI_LAUNCHER: command },
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    };
  }
  return { file: command, args, options: { cwd, env, windowsHide: true } };
}

export function spawnManaged(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const call = invocation(command, args, cwd, env);
  const job = createProcessJob();
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(call.file, call.args, {
      ...call.options,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
  } catch (error) {
    job.close();
    throw error;
  }
  let hasWindowsJob = false;
  const exited = new Promise<void>((resolve) => {
    child.once("close", () => {
      job.close();
      resolve();
    });
  });
  child.once("spawn", () => {
    try {
      job.assign(child.pid!);
      hasWindowsJob = process.platform === "win32";
    } catch (error) {
      child.emit("error", error);
      child.kill();
    }
  });
  return {
    child,
    exited,
    isAlive() {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
      try {
        process.kill(child.pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) {
        job.close();
        return;
      }
      job.close();
      // Closing our Windows job terminates its entire worker tree. Avoid
      // starting taskkill for a PID the kernel may already have released.
      if (!hasWindowsJob) child.kill("SIGKILL");
      const timer = new AbortController();
      try {
        await Promise.race([exited, delay(1500, undefined, { signal: timer.signal })]);
      } finally {
        timer.abort();
      }
    },
  };
}
