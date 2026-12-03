import { spawnManaged, findExecutable } from "@agentdeck/adapters/process";
import { HubError } from "@agentdeck/protocol";
import { redactText } from "../db/redact.js";

export interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
}
export class Git {
  constructor(private readonly hooks: string) {}
  async run(
    cwd: string,
    args: string[],
    options: {
      input?: string | Buffer;
      env?: Record<string, string>;
      signal?: AbortSignal;
      codes?: number[];
      limit?: number;
      truncate?: boolean;
    } = {},
  ): Promise<GitResult> {
    const command = findExecutable("git", process.platform === "win32" ? ["git.exe"] : ["git"]);
    if (!command) throw new HubError("GIT_NOT_INSTALLED", "Install Git before using isolated worktrees.");
    const signal = options.signal ?? AbortSignal.timeout(120000);
    signal.throwIfAborted();
    const env = { ...process.env };
    for (const key of Object.keys(env))
      if (
        /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(
          key,
        )
      )
        delete env[key];
    Object.assign(
      env,
      {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        GIT_AUTHOR_NAME: "AgentDeck",
        GIT_AUTHOR_EMAIL: "agentdeck@localhost",
        GIT_COMMITTER_NAME: "AgentDeck",
        GIT_COMMITTER_EMAIL: "agentdeck@localhost",
      },
      options.env,
    );
    const managed = spawnManaged(
      command,
      [
        "--no-pager",
        "--literal-pathspecs",
        "-c",
        `core.hooksPath=${this.hooks}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      cwd,
      env,
    );
    const chunks: Buffer[] = [];
    let size = 0,
      stderr = "",
      truncated = false,
      overflow = false;
    const limit = options.limit ?? 16 * 1024 * 1024;
    managed.child.stdout.on("data", (chunk: Buffer) => {
      const available = limit - size;
      if (size < limit) {
        const selected = chunk.subarray(0, limit - size);
        chunks.push(selected);
        size += selected.length;
      }
      if (chunk.length > available) {
        truncated = true;
        if (!options.truncate) {
          overflow = true;
          void managed.kill();
        }
      }
    });
    managed.child.stderr.on("data", (chunk) => {
      if (stderr.length < 16000) stderr += chunk.toString().slice(0, 16000 - stderr.length);
    });
    const abort = () => {
      void managed.kill();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const code = await new Promise<number>((resolve, reject) => {
        managed.child.once("error", reject);
        managed.child.once("close", (code) => resolve(code ?? -1));
        managed.child.stdin.on("error", () => {});
        managed.child.stdin.end(options.input);
      });
      signal.throwIfAborted();
      if (overflow) throw new HubError("GIT_OUTPUT_LIMIT", "This Git result exceeds the local review limit.");
      const result = { code, stdout: Buffer.concat(chunks), stderr, truncated };
      if (!(options.codes ?? [0]).includes(code))
        throw new HubError(
          "GIT_FAILED",
          `Git ${args[0]} failed: ${redactText(stderr.trim() || "exit " + code).slice(0, 1600)}`,
        );
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) await managed.kill();
    }
  }
  async text(cwd: string, args: string[], options?: Parameters<Git["run"]>[2]) {
    return (await this.run(cwd, args, options)).stdout.toString("utf8").trim();
  }
}
