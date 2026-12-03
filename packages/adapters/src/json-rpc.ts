import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { spawnManaged } from "./process.js";

export class JsonRpcProcess extends EventEmitter {
  private readonly managed: ReturnType<typeof spawnManaged>;
  private readonly pending = new Map<number, { finish(error?: Error, result?: any): void }>();
  private nextId = 0;
  private buffer = "";
  private stopping: Promise<void> | undefined;
  private failure: Error | undefined;

  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    super();
    this.managed = spawnManaged(command, args, cwd, env);
    this.managed.child.stderr.resume();
    this.managed.child.stdout.setEncoding("utf8");
    this.managed.child.stdout.on("data", (text) => this.receive(text));
    this.managed.child.once("error", (error) => this.fail(error));
    this.managed.child.stdin.on("error", (error) => this.fail(error));
    this.managed.child.once("close", () => this.fail(new Error("The Agent protocol process disconnected.")));
  }
  get pid() {
    return this.managed.child.pid;
  }
  isAlive() {
    return !this.failure && this.managed.isAlive();
  }

  private receive(text: string) {
    this.buffer += text;
    if (this.buffer.length > 16000000) {
      this.fail(new Error("The Agent protocol message exceeds the size limit."));
      void this.force();
      return;
    }
    try {
      for (let end; (end = this.buffer.indexOf("\n")) >= 0; ) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id !== undefined && !message.method) {
          this.pending
            .get(message.id)
            ?.finish(
              message.error
                ? new Error(message.error.message ?? "The Agent rejected this RPC request.")
                : undefined,
              message.result,
            );
        } else if (message.method && message.id !== undefined) this.emit("request", message);
        else if (message.method) this.emit("notification", message);
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }
  private fail(error: Error) {
    this.failure ??= error;
    for (const pending of this.pending.values()) pending.finish(error);
    this.emit("failure", error);
  }
  private send(message: unknown) {
    if (this.failure) throw this.failure;
    this.managed.child.stdin.write(JSON.stringify(message) + "\n");
  }
  notify(method: string, params: unknown) {
    this.send({ method, params });
  }
  respond(id: number | string, result?: unknown, error?: { code: number; message: string }) {
    this.send({ id, ...(error ? { error } : { result }) });
  }
  request(method: string, params: unknown, signal: AbortSignal): Promise<any> {
    signal.throwIfAborted();
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const finish = (error?: Error, result?: any) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => finish(signal.reason);
      this.pending.set(id, { finish });
      signal.addEventListener("abort", abort, { once: true });
      try {
        this.send({ id, method, params });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  async force() {
    await this.managed.kill();
  }
  close() {
    this.stopping ??= (async () => {
      this.managed.child.stdin.end();
      const timer = new AbortController();
      try {
        const exited = await Promise.race([
          this.managed.exited.then(() => true),
          delay(1500, false, { signal: timer.signal }),
        ]);
        if (!exited) await this.managed.kill();
      } finally {
        timer.abort();
      }
    })();
    return this.stopping;
  }
}
