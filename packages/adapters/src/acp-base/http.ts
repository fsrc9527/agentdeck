async function* sseMessages(body: ReadableStream<Uint8Array>) {
  let buffer = "";
  let data: string[] = [];
  let size = 0;
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    if (buffer.length + size > 2000000) throw new Error("The ACP event exceeds the size limit.");
    for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (line.startsWith("data:")) {
        const value = line.slice(5).replace(/^ /, "");
        size += value.length;
        data.push(value);
      } else if (!line && data.length) {
        yield JSON.parse(data.join("\n"));
        data = [];
        size = 0;
      }
    }
  }
}

export function createHttpAcp(worker: { endpoint: string; password: string }) {
  let connection: { connectionId: string; sessionToken: string } | undefined;
  let nextId = 0;
  const send = async (suffix: string, method: string, signal: AbortSignal, message?: unknown) => {
    const response = await fetch(worker.endpoint + suffix, {
      method,
      redirect: "error",
      signal,
      headers: {
        "X-CodeBuddy-Request": "1",
        Authorization: "Bearer " + worker.password,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(connection
          ? { "acp-connection-id": connection.connectionId, "acp-session-token": connection.sessionToken }
          : {}),
      },
      body: message === undefined ? undefined : JSON.stringify(message),
    });
    if (response.ok) return response;
    await response.body?.cancel();
    throw new Error(`WorkBuddy ACP returned HTTP ${response.status}.`);
  };
  const notify = async (method: string, signal: AbortSignal, message?: unknown) => {
    const response = await send("", method, signal, message);
    await response.body?.cancel();
  };
  const request = async (
    method: string,
    params: any,
    signal: AbortSignal,
    onUpdate?: (event: any) => void,
  ): Promise<any> => {
    const id = ++nextId;
    const response = await send("", "POST", signal, { jsonrpc: "2.0", id, method, params });
    const messages = response.headers.get("content-type")?.includes("text/event-stream")
      ? sseMessages(response.body!)
      : [await response.json()];
    for await (const message of messages) {
      if (message.jsonrpc !== "2.0") continue;
      if (message.id === id && !message.method) {
        if (message.error)
          throw new Error(
            `WorkBuddy ${method}: ${message.error.message ?? "request rejected"} ${message.error.data?.details ?? ""}`,
          );
        return message.result;
      }
      if (message.method === "session/update" && message.params?.sessionId === params.sessionId)
        onUpdate?.(message.params.update);
      if (message.method && message.id !== undefined)
        await notify("POST", AbortSignal.any([signal, AbortSignal.timeout(5000)]), {
          jsonrpc: "2.0",
          id: message.id,
          ...(message.method === "session/request_permission"
            ? { result: { outcome: { outcome: "cancelled" } } }
            : { error: { code: -32601, message: "Unsupported ACP client request" } }),
        });
    }
    throw new Error(`WorkBuddy disconnected before ${method} finished.`);
  };
  return {
    request,
    async connect(signal: AbortSignal) {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const response = await send("/connect", "POST", timeout);
      const identity = await response.json();
      if (
        typeof identity.connectionId !== "string" ||
        !identity.connectionId ||
        typeof identity.sessionToken !== "string" ||
        !identity.sessionToken
      )
        throw new Error("WorkBuddy returned invalid ACP credentials.");
      connection = identity;
      const initialized = await request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "agentdeck", version: "0.1.0" },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        },
        timeout,
      );
      if (initialized.protocolVersion !== 1 || initialized.agentCapabilities?.loadSession !== true)
        throw new Error("This WorkBuddy version does not support ACP session loading.");
    },
    async cancel(sessionId: string) {
      if (connection)
        await notify("POST", AbortSignal.timeout(2000), {
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId },
        });
    },
    async close() {
      if (connection) await notify("DELETE", AbortSignal.timeout(2000));
    },
  };
}
