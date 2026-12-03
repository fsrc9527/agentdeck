import { dirname, join } from "node:path";
import { discoverDesktops } from "@agentdeck/win-dock/catalog";
import { AcpAdapter } from "../acp-base/adapter.js";
import { executable, findExecutable } from "../process.js";
import type { WarmPool } from "../warm-pool.js";

async function findDsh() {
  const existing = findExecutable("dsh", process.platform === "win32" ? ["dsh.exe", "dsh.cmd"] : ["dsh"]);
  if (existing || process.platform !== "win32") return existing;
  const desktop = (await discoverDesktops()).find(({ agentType }) => agentType === "dsh")?.executablePath;
  const command = desktop && join(dirname(desktop), "resources", "runtime", "cli", "bin", "dsh.cmd");
  if (executable(command)) return command;
}

export function createDshAdapter(pool?: WarmPool) {
  return new AcpAdapter(
    {
      agentType: "dsh",
      find: findDsh,
      args: ["--profile", "acp"],
      effortId: "reasoning_effort",
      supportsPermissionChange: false,
      releaseSessionOnIdle: true,
      env: (edit) => ({ ...process.env, DSH_PERMISSION_MODE: edit ? "workspace-write" : "read-only" }),
      decodeModel(value) {
        try {
          const pair = JSON.parse(value);
          return Array.isArray(pair) && pair.length === 2 ? pair.join("/") : "";
        } catch {
          return "";
        }
      },
    },
    pool,
  );
}
