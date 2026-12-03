import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { spawnManaged } from "../process.js";

export function createAcp(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onUpdate: (update: any) => void,
) {
  const process = spawnManaged(command, args, cwd, env);
  let spawnError: Error | undefined;
  process.child.once("error", (error) => {
    spawnError = error;
  });
  process.child.stderr.resume();
  const connection = client()
    .onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }))
    .onNotification("session/update", (event) => {
      onUpdate(event.params);
    })
    .connect(
      ndJsonStream(
        Writable.toWeb(process.child.stdin),
        Readable.toWeb(process.child.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
    );
  let closing: Promise<void> | undefined;
  let killing: Promise<void> | undefined;
  const request = async (method: string, params: any, signal: AbortSignal): Promise<any> => {
    signal.throwIfAborted();
    try {
      return await connection.agent.request(method as any, params, {
        cancellationSignal: signal,
        stopWaitingOnCancel: true,
      });
    } catch (error) {
      throw spawnError ?? error;
    }
  };
  return {
    get pid() {
      return process.child.pid;
    },
    isAlive() {
      return !spawnError && process.isAlive();
    },
    request,
    async initialize(signal: AbortSignal) {
      return request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "agentdeck", version: "0.1.0" },
          clientCapabilities: {},
        },
        signal,
      );
    },
    async cancel(sessionId?: string, force = false) {
      if (force) {
        killing ??= process.kill();
        await killing;
        return;
      }
      if (sessionId) await connection.agent.notify("session/cancel", { sessionId }).catch(() => {});
    },
    close(sessionId?: string) {
      closing ??= (async () => {
        if (killing) await killing;
        try {
          if (sessionId && process.isAlive())
            await request("session/close", { sessionId }, AbortSignal.timeout(1500));
        } catch {}
        connection.close();
        process.child.stdin.end();
        const timer = new AbortController();
        try {
          const exited = await Promise.race([
            process.exited.then(() => true),
            delay(1500, false, { signal: timer.signal }),
          ]);
          if (!exited) await process.kill();
        } finally {
          timer.abort();
        }
      })();
      return closing;
    },
  };
}

export function configOption(session: any, id: string): any {
  return session?.configOptions?.find((option: any) => option.id === id);
}
export function choices(option: any): Array<{ value: string; name?: string }> {
  return option?.options?.flatMap((choice: any) => choice.options ?? [choice]) ?? [];
}

export async function setOption(
  acp: ReturnType<typeof createAcp>,
  sessionId: string,
  session: any,
  configId: string,
  value: string | undefined,
  signal: AbortSignal,
) {
  if (value === undefined || configOption(session, configId)?.currentValue === value) return session;
  const updated = await acp.request("session/set_config_option", { sessionId, configId, value }, signal);
  if (configOption(updated, configId)?.currentValue !== value)
    throw new Error(`The Agent did not confirm ${configId} ${value}.`);
  return updated;
}
