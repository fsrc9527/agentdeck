import { createInterface } from "node:readline";
import { HubProxy } from "./proxy.js";

const pending = new Set<Promise<void>>();
const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const proxy = new HubProxy(output);

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    output({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } });
    continue;
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    output({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } });
    continue;
  }
  if (message.method === "initialize") {
    await proxy.forward(message);
    continue;
  }
  const request = proxy.forward(message).finally(() => pending.delete(request));
  pending.add(request);
}
await Promise.allSettled(pending);
await proxy.close();
