import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

interface Connection {
  endpoint: string;
  token: string;
  instanceId: string;
  key: string;
}
interface Backend extends Connection {
  sessionId: string;
  protocolVersion: string;
  initialized: unknown;
  controller: AbortController;
}

function connection(): Connection {
  let runtimeFile = process.env.AGENTDECK_RUNTIME_FILE,
    token = process.env.AGENTDECK_TOKEN,
    instanceId = process.env.AGENTDECK_INSTANCE_ID;
  if (process.env.AGENTDECK_BINDING_FILE) {
    let binding: any;
    try {
      binding = JSON.parse(readFileSync(process.env.AGENTDECK_BINDING_FILE, "utf8"));
    } catch {
      throw new Error("AgentDeck's private binding is unavailable. Open AgentDeck and connect this Agent.");
    }
    if (binding?.schema !== 1)
      throw new Error("AgentDeck's private binding is invalid. Reconnect this Agent.");
    if (binding.state !== "connected")
      throw new Error(
        binding.state === "off"
          ? "Enable Read-Only or Master collaboration for this Agent in AgentDeck."
          : "This Agent is closed or AgentDeck is offline. Reopen it in AgentDeck.",
      );
    if (typeof binding.runtimeFile !== "string" || !isAbsolute(binding.runtimeFile))
      throw new Error("AgentDeck's private binding is invalid. Reconnect this Agent.");
    runtimeFile = binding.runtimeFile;
    token = binding.token;
    instanceId = binding.instanceId;
  }
  if (typeof token !== "string" || !token || typeof instanceId !== "string" || !instanceId)
    throw new Error("AgentDeck instance credentials are required. Reconnect this Agent.");
  const path =
    runtimeFile ??
    join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "AgentDeck", "runtime.json");
  let runtime: any;
  try {
    runtime = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("AgentDeck is offline. Open it and reconnect this Agent.");
  }
  let base: URL;
  try {
    base = new URL(runtime.url);
  } catch {
    throw new Error("AgentDeck's local runtime address is invalid.");
  }
  if (
    base.hostname !== "127.0.0.1" ||
    base.protocol !== "http:" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error("AgentDeck must use a local loopback address.");
  const endpoint = new URL("/mcp", base).href;
  return { endpoint, token, instanceId, key: `${endpoint}\n${instanceId}\n${token}` };
}
function headers(backend: Connection & Partial<Backend>, stream = false): Record<string, string> {
  return {
    Authorization: `Bearer ${backend.token}`,
    Accept: stream ? "text/event-stream" : "application/json, text/event-stream",
    "Content-Type": "application/json",
    ...(backend.sessionId ? { "mcp-session-id": backend.sessionId } : {}),
    ...(backend.protocolVersion ? { "mcp-protocol-version": backend.protocolVersion } : {}),
  };
}
function message(error: unknown, token?: string) {
  const text = error instanceof Error ? error.message : "Hub connection failed";
  return token ? text.replaceAll(token, "[redacted]") : text;
}

/** The native stdio session survives Hub restarts; credentials and the loopback port are read for each call. */
export class HubProxy {
  private backend?: Backend;
  private connecting?: { key: string; promise: Promise<Backend> };
  private initialization?: unknown;
  private generation = 0;
  constructor(
    private readonly output: (value: unknown) => void,
    private readonly subscribe = true,
  ) {}
  private reset() {
    this.generation++;
    this.backend?.controller.abort();
    this.backend = undefined;
    this.connecting = undefined;
  }
  private ensure(info: Connection) {
    if (this.backend?.key === info.key) return Promise.resolve(this.backend);
    if (this.connecting?.key === info.key) return this.connecting.promise;
    this.reset();
    const generation = this.generation,
      promise = this.connect(info, generation);
    this.connecting = { key: info.key, promise };
    void promise
      .finally(() => {
        if (this.connecting?.promise === promise) this.connecting = undefined;
      })
      .catch(() => {});
    return promise;
  }
  private async connect(info: Connection, generation: number): Promise<Backend> {
    if (!this.initialization) throw new Error("Initialize the AgentDeck MCP connection first.");
    const controller = new AbortController();
    const response = await fetch(info.endpoint, {
      method: "POST",
      headers: headers(info),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "agentdeck-handshake",
        method: "initialize",
        params: this.initialization,
      }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    });
    const data = await response.json();
    if (!response.ok || data.error)
      throw new Error(
        message(
          new Error(data.error?.message ?? data.message ?? "AgentDeck rejected the MCP connection."),
          info.token,
        ),
      );
    const sessionId = response.headers.get("mcp-session-id"),
      protocolVersion = data.result?.protocolVersion;
    if (!sessionId || typeof protocolVersion !== "string")
      throw new Error("AgentDeck did not establish a valid MCP session.");
    const backend: Backend = { ...info, sessionId, protocolVersion, initialized: data.result, controller };
    if (generation !== this.generation) {
      controller.abort();
      throw new Error("The AgentDeck binding changed during connection. Retry this request.");
    }
    const ready = await fetch(info.endpoint, {
      method: "POST",
      headers: headers(backend),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    });
    await ready.body?.cancel();
    if (!ready.ok) throw new Error("AgentDeck did not confirm MCP initialization.");
    if (generation !== this.generation) {
      controller.abort();
      throw new Error("The AgentDeck binding changed during connection. Retry this request.");
    }
    this.backend = backend;
    if (this.subscribe) void this.notifications(backend).catch(() => {});
    return backend;
  }
  private async notifications(backend: Backend) {
    const response = await fetch(backend.endpoint, {
      headers: headers(backend, true),
      signal: backend.controller.signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return;
    }
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const bytes of response.body) {
      buffer += decoder.decode(bytes, { stream: true }).replaceAll("\r\n", "\n");
      if (buffer.length > 1024 * 1024) throw new Error("The Hub notification exceeded the stream limit.");
      for (let end; (end = buffer.indexOf("\n\n")) >= 0; ) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) {
          const notification = JSON.parse(data);
          if (this.backend === backend && notification.method && notification.id === undefined)
            this.output(notification);
        }
      }
    }
  }
  async forward(request: any) {
    let info: Connection | undefined;
    try {
      if (request.method === "notifications/initialized") return;
      if (request.method === "initialize") this.initialization = request.params;
      try {
        info = connection();
      } catch (error) {
        this.reset();
        throw error;
      }
      let backend = await this.ensure(info);
      if (request.method === "initialize") {
        this.output({ jsonrpc: "2.0", id: request.id, result: backend.initialized });
        return;
      }
      let response = await this.post(backend, request);
      // 401/404 reject before executing a tool. Never replay a request after a timeout or lost response.
      if (response.status === 401 || response.status === 404) {
        await response.body?.cancel();
        this.reset();
        info = connection();
        backend = await this.ensure(info);
        response = await this.post(backend, request);
      }
      if (response.status === 202 || response.status === 204) {
        await response.body?.cancel();
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.message ?? data.error?.message ?? `Hub HTTP ${response.status}`);
      this.output(data);
    } catch (error) {
      if (request.id !== undefined)
        this.output({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32000, message: message(error, info?.token) },
        });
    }
  }
  private post(backend: Backend, request: unknown) {
    return fetch(backend.endpoint, {
      method: "POST",
      headers: headers(backend),
      body: JSON.stringify(request),
      signal: backend.controller.signal,
    });
  }
  async close() {
    const backend = this.backend;
    this.reset();
    if (backend)
      await fetch(backend.endpoint, {
        method: "DELETE",
        headers: headers(backend),
        signal: AbortSignal.timeout(1000),
      }).catch(() => {});
  }
}
