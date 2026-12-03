import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { discoverDesktops } from "@agentdeck/win-dock/catalog";
import { parse } from "jsonc-parser";
import { AcpAdapter } from "../acp-base/adapter.js";
import { executable, executeFile, findExecutable, invocation } from "../process.js";
import type { HistoryEvent, HubMcpConnectionInfo } from "../types.js";
import type { WarmPool } from "../warm-pool.js";
import { SqliteSessionHistory } from "../history/sqlite.js";

class OpenCodeAdapter extends AcpAdapter {
  private readonly history = new SqliteSessionHistory();
  listSessions(instanceId: string) {
    return this.history.listSessions(instanceId);
  }
  readSessionTurns(instanceId: string, id: string) {
    return this.history.readSessionTurns(instanceId, id);
  }
  readNativeHistory(instanceId: string, id: string) {
    return this.history.readNativeHistory(instanceId, id);
  }
  watchExternalChanges(instanceId: string, callback: (event: HistoryEvent) => void) {
    return this.history.watch(instanceId, callback);
  }
  protected nativeTurnId(sessionId: string, prompt: string, startedAt: number) {
    return this.history.findUserTurn(sessionId, prompt, startedAt);
  }
  historyMetrics() {
    return this.history.metrics();
  }
  async dispose() {
    await this.history.dispose();
    await super.dispose();
  }
}

async function findOpenCode() {
  const command = findExecutable(
    "opencode",
    process.platform === "win32" ? ["opencode.exe", "opencode-cli.exe", "opencode.cmd"] : ["opencode"],
  );
  if (command || process.platform !== "win32") return command;
  const desktop = (await discoverDesktops()).find(
    ({ agentType }) => agentType === "opencode",
  )?.executablePath;
  const bundled = desktop && join(dirname(desktop), "resources", "opencode-cli.exe");
  if (executable(bundled)) return bundled;
}

export function createOpenCodeAdapter(pool?: WarmPool) {
  const mode = "agentdeck-" + randomUUID();
  const environment = (edit: boolean, hub?: HubMcpConnectionInfo): NodeJS.ProcessEnv => {
    const errors: any[] = [];
    const existing = parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}", errors, { allowTrailingComma: true });
    if (errors.length || !existing || typeof existing !== "object" || Array.isArray(existing))
      throw new Error("OPENCODE_CONFIG_CONTENT must be a valid JSONC object.");
    const permission = {
      "*": "deny",
      read: "allow",
      glob: "allow",
      grep: "allow",
      list: "allow",
      edit: edit ? "allow" : "deny",
      external_directory: "deny",
      ...(hub ? { "agent_hub_*": "allow" } : {}),
    };
    return {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        ...existing,
        autoupdate: false,
        formatter: false,
        lsp: false,
        agent: { ...existing.agent, [mode]: { mode: "primary", permission } },
      }),
      OPENCODE_SERVER_USERNAME: "agentdeck",
      OPENCODE_SERVER_PASSWORD: randomUUID(),
    };
  };
  return new OpenCodeAdapter(
    {
      agentType: "opencode",
      find: findOpenCode,
      args: ["acp", "--pure", "--hostname", "127.0.0.1", "--port", "0", "--mdns=false"],
      effortId: "effort",
      mode,
      supportsPermissionChange: true,
      env: environment,
      decodeModel: (value) => value,
      async modelIds(command, cwd, signal) {
        const call = invocation(command, ["models", "--pure"], cwd, environment(false));
        const result = await executeFile(call.file, call.args, {
          ...call.options,
          signal,
          timeout: 30000,
          maxBuffer: 1000000,
          encoding: "utf8",
        });
        return result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => /^[^\s/]+\/\S+$/.test(line));
      },
    },
    pool,
  );
}
