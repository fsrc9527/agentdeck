import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { HubError } from "@agentdeck/protocol";

interface RuntimeDescriptor {
  pid: number;
  httpPort: number;
  csrfToken: string;
  lsVersion?: string;
}
type Service = "conversations" | "language-server";
const services: Record<Service, string> = {
  conversations: "product.v1.ConversationService",
  "language-server": "exa.language_server_pb.LanguageServerService",
};

/** Connect JSON endpoints and field names are from the installed language server's protobuf descriptors. */
export class AntigravityClient {
  constructor(private readonly runtime: RuntimeDescriptor) {}
  get version() {
    return this.runtime.lsVersion;
  }

  static async discover(
    signal: AbortSignal,
    dataDirectory = process.env.AGENTDECK_ANTIGRAVITY_DATA_DIR ?? join(homedir(), ".gemini", "antigravity"),
  ) {
    const directory = join(dataDirectory, "daemon");
    const files = await readdir(directory).catch(() => []);
    const candidates = await Promise.all(
      files
        .filter((name) => /^hub_\d+\.json$/.test(name))
        .map(async (name) => {
          const path = join(directory, name);
          return { path, modified: (await stat(path).catch(() => null))?.mtimeMs ?? 0 };
        }),
    );
    for (const candidate of candidates.sort((a, b) => b.modified - a.modified)) {
      signal.throwIfAborted();
      try {
        const descriptor: RuntimeDescriptor = JSON.parse(await readFile(candidate.path, "utf8"));
        if (
          !Number.isSafeInteger(descriptor.pid) ||
          descriptor.pid < 1 ||
          !Number.isSafeInteger(descriptor.httpPort) ||
          descriptor.httpPort < 1 ||
          descriptor.httpPort > 65535 ||
          typeof descriptor.csrfToken !== "string" ||
          !descriptor.csrfToken
        )
          continue;
        process.kill(descriptor.pid, 0);
        const client = new AntigravityClient(descriptor);
        // PID files can outlive their process and PIDs can be reused. Probe the actual protocol too.
        const result = await client.request(
          "conversations",
          "ListConversations",
          { pageSize: 1 },
          AbortSignal.any([signal, AbortSignal.timeout(1500)]),
        );
        if (result && typeof result === "object" && !Array.isArray(result)) return client;
      } catch {
        signal.throwIfAborted();
      }
    }
    throw new HubError(
      "ANTIGRAVITY_NOT_RUNNING",
      "Antigravity's local conversation service is unavailable.",
      "Open Antigravity Desktop and finish signing in, then retry detection.",
    );
  }

  async request(
    service: Service,
    method: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<any> {
    if (!/^[A-Za-z]+$/.test(method)) throw new Error("Invalid Antigravity RPC method.");
    const response = await fetch(`http://127.0.0.1:${this.runtime.httpPort}/${services[service]}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        "x-codeium-csrf-token": this.runtime.csrfToken,
      },
      body: JSON.stringify(input),
      signal,
    });
    // Unknown service paths return the desktop SPA with HTTP 200 on some releases.
    if (!response.headers.get("content-type")?.includes("application/json")) {
      await response.body?.cancel();
      throw new HubError(
        "ANTIGRAVITY_PROTOCOL_MISMATCH",
        `Antigravity ${method} did not return Connect JSON.`,
        "Check the installed Antigravity version.",
      );
    }
    const result = await response.json();
    if (!response.ok) {
      const message =
        typeof result?.message === "string"
          ? result.message.replaceAll(this.runtime.csrfToken, "[redacted]").slice(0, 800)
          : `HTTP ${response.status}`;
      throw new HubError("ANTIGRAVITY_RPC_FAILED", `${method}: ${message}`);
    }
    return result;
  }
}
