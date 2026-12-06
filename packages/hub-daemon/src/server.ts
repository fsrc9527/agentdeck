import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { errorResult, HubError, hubRoles, nativeSetupTargets, type HubIdentity } from "@agentdeck/protocol";
import { redact, registerSecret } from "./db/redact.js";
import type { Hub } from "./hub.js";
import { createMcpServer } from "./mcp/server.js";

interface McpConnection {
  transport: StreamableHTTPServerTransport;
  server: ReturnType<typeof createMcpServer>;
  identity: HubIdentity;
}
const roleSchema = z.enum(hubRoles);
const setupTarget = z.enum(nativeSetupTargets);
const adminSchemas: Record<string, z.ZodType> = {
  open: z
    .object({
      agentType: z.string().min(1),
      cwd: z.string().min(1).optional(),
      displayName: z.string().max(120).optional(),
      instanceId: z.string().max(120).optional(),
      role: roleSchema.optional(),
    })
    .strict(),
  close: z.object({ instanceId: z.string() }).strict(),
  role: z.object({ instanceId: z.string(), role: roleSchema }).strict(),
  workspace: z.object({ instanceId: z.string(), cwd: z.string().min(1) }).strict(),
  approve: z.object({ taskId: z.string(), decision: z.enum(["once", "session", "deny"]) }).strict(),
  cancel: z.object({ taskId: z.string() }).strict(),
  capabilities: z
    .object({ instanceId: z.string(), model: z.string().optional(), refresh: z.boolean().optional() })
    .strict(),
  session: z.object({ instanceId: z.string(), sessionId: z.string() }).strict(),
  close_tab: z.object({ sessionId: z.string() }).strict(),
  setup_preview: z.object({ target: setupTarget, instanceId: z.string().optional() }).strict(),
  setup_install: z.object({ target: setupTarget, instanceId: z.string().min(1) }).strict(),
  setup_uninstall: z.object({ target: setupTarget }).strict(),
  setup_reload: z.object({ target: setupTarget }).strict(),
  worktree_preview: z.object({ worktreeId: z.string().uuid() }).strict(),
  worktree_changes: z.object({ worktreeId: z.string().uuid() }).strict(),
  worktree_view: z.object({ reviewId: z.string().uuid() }).strict(),
  worktree_content: z
    .object({
      reviewId: z.string().uuid(),
      path: z.string().min(1).max(4096),
      side: z.enum(["base", "source", "agent", "result"]),
    })
    .strict(),
  worktree_resolve: z
    .object({
      reviewId: z.string().uuid(),
      revision: z.number().int().positive(),
      path: z.string().min(1).max(4096),
      choice: z.enum(["source", "agent", "delete", "text", "result"]),
      text: z.string().max(512000).optional(),
    })
    .strict(),
  worktree_merge: z.object({ reviewId: z.string().uuid(), revision: z.number().int().positive() }).strict(),
  worktree_remove: z.object({ worktreeId: z.string().uuid() }).strict(),
};

export async function startServer(hub: Hub, options: { port?: number; adminToken?: string } = {}) {
  const adminToken = options.adminToken ?? randomBytes(32).toString("base64url");
  registerSecret(adminToken);
  const connections = new Map<string, McpConnection>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  let url = "";
  let closed = false;

  const admin = (request: IncomingMessage) => {
    const token = bearer(request);
    return Boolean(
      token &&
        token.length === adminToken.length &&
        timingSafeEqual(Buffer.from(token), Buffer.from(adminToken)),
    );
  };
  const trustedRequest = (request: IncomingMessage) => {
    if (request.headers.host !== new URL(url).host)
      throw new HubError("INVALID_HOST", "Use the local AgentDeck address.");
    if (request.headers.origin && request.headers.origin !== url)
      throw new HubError("INVALID_ORIGIN", "This browser origin cannot access AgentDeck.");
  };
  const http = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      if (!response.headersSent)
        json(
          response,
          error instanceof HubError && ["AUTH_REQUIRED", "AGENT_NOT_OPEN"].includes(error.code) ? 401 : 400,
          redact(errorResult(error)),
        );
      else response.end();
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    trustedRequest(request);
    const path = new URL(request.url ?? "/", url).pathname;
    if (path === "/health" && request.method === "GET") {
      json(response, 200, { ok: true, service: "agent-hub", version: "0.1.0" });
      return;
    }
    if (path.startsWith("/admin/")) {
      if (!admin(request)) throw new HubError("AUTH_REQUIRED", "Desktop authentication is required.");
      if (path === "/admin/state" && request.method === "GET") {
        json(response, 200, hub.state());
        return;
      }
      if (path === "/admin/installations" && request.method === "GET") {
        const adapters = await Promise.all(
          hub.registry.adapters.list().map(async (adapter) => ({
            agentType: adapter.agentType,
            ...(await adapter.detectInstallation()),
          })),
        );
        json(response, 200, { adapters });
        return;
      }
      const action = path.slice("/admin/".length);
      if (request.method !== "POST") {
        json(response, 405, { error: "POST required" });
        return;
      }
      const input = await body(request);
      if (action === "credentials") {
        const { instanceId } = z.object({ instanceId: z.string() }).strict().parse(input);
        json(response, 200, { instanceId, token: hub.registry.credentials(instanceId) }, false);
        return;
      }
      const schema = adminSchemas[action];
      json(response, 200, await hub.admin(action, schema ? schema.parse(input) : input));
      return;
    }
    if (path !== "/mcp") {
      json(response, 404, { error: "Not found" });
      return;
    }
    const identity = hub.registry.authenticate(bearer(request));
    const sessionHeader = request.headers["mcp-session-id"];
    const sessionId = typeof sessionHeader === "string" ? sessionHeader : undefined;
    let connection = sessionId ? connections.get(sessionId) : undefined;
    const parsed = request.method === "POST" ? await body(request) : undefined;
    if (connection) {
      if (
        connection.identity.instanceId !== identity.instanceId ||
        connection.identity.taskId !== identity.taskId
      )
        throw new HubError("AUTH_REQUIRED", "This MCP session belongs to another Agent or task.");
    } else if (request.method === "POST" && !sessionId && isInitializeRequest(parsed)) {
      if (connections.size >= 100) throw new HubError("CONNECTION_LIMIT", "Too many live MCP sessions.");
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          connections.set(id, connection!);
        },
      });
      const server = createMcpServer(hub, identity);
      connection = { transport, server, identity };
      transport.onclose = () => {
        if (transport.sessionId) {
          connections.delete(transport.sessionId);
          hub.setup?.clientDisconnected(transport.sessionId);
        }
      };
      await server.connect(transport);
    }
    if (!connection) {
      json(response, 404, { error: "MCP session not found. Initialize a new connection." });
      return;
    }
    if (request.method === "GET" && !identity.taskId && connection.transport.sessionId) {
      const id = connection.transport.sessionId;
      response.once("close", () => hub.setup?.clientDisconnected(id));
      const writeHead = response.writeHead;
      response.writeHead = function (this: ServerResponse, ...args: any[]) {
        response.writeHead = writeHead;
        const result = Reflect.apply(writeHead, this, args);
        if (response.statusCode === 200 && !response.destroyed)
          hub.setup?.clientConnected(id, identity.instanceId);
        return result;
      };
      await connection.transport.handleRequest(request, response, parsed);
    } else {
      await connection.transport.handleRequest(request, response, parsed);
      if (
        request.method === "POST" &&
        parsed?.method === "tools/list" &&
        !identity.taskId &&
        response.statusCode === 200
      )
        hub.setup?.clientReadTools(identity.instanceId);
    }
  }

  http.on("upgrade", (request, socket, head) => {
    try {
      trustedRequest(request);
      if (request.url !== "/events" || !admin(request)) {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(request, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: "connected", sequence: hub.state().sequence }));
      });
    } catch {
      socket.destroy();
    }
  });
  const changed = (event: any) => {
    for (const client of sockets.clients) {
      if (client.readyState === client.OPEN && client.bufferedAmount < 1000000)
        client.send(JSON.stringify(event));
    }
    if (["task", "role", "registry"].includes(event.type))
      for (const [id, connection] of connections) {
        const instance = hub.store.instance(connection.identity.instanceId);
        const task = connection.identity.taskId ? hub.store.task(connection.identity.taskId) : undefined;
        if (!instance?.is_open || (connection.identity.taskId && task?.status !== "running")) {
          connections.delete(id);
          hub.setup?.clientDisconnected(id);
          void connection.server.close().catch(() => {});
        } else if (["role", "registry"].includes(event.type)) connection.server.sendToolListChanged();
      }
  };
  hub.on("event", changed);
  http.listen(options.port ?? 0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("The Hub did not obtain a local TCP address.");
  url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    adminToken,
    http,
    async close() {
      if (closed) return;
      closed = true;
      hub.off("event", changed);
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      hub.setup?.dispose();
      await hub.history.dispose();
      await hub.engine.dispose();
      await Promise.allSettled([...connections.values()].map((connection) => connection.server.close()));
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      hub.store.close();
    },
  };
}

function bearer(request: IncomingMessage) {
  return /^Bearer ([^ ]+)$/.exec(request.headers.authorization ?? "")?.[1];
}
function json(response: ServerResponse, code: number, value: unknown, scrub = true) {
  response.writeHead(code, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(scrub ? redact(value) : value));
}
async function body(request: IncomingMessage) {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    total += chunk.length;
    if (total > 1500000)
      throw new HubError("PAYLOAD_TOO_LARGE", "The request exceeds the local request size limit.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HubError("INVALID_JSON", "Send a valid JSON request.");
  }
}
