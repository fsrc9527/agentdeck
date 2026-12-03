import { HubError } from "@agentdeck/protocol";

export interface WarmWorker {
  readonly pid?: number;
  isAlive(): boolean;
  close(): Promise<void>;
}
interface Entry {
  key: string;
  scope: string;
  kind: string;
  signature: string;
  value: WarmWorker;
  busy: boolean;
  idleOrder: number;
  timer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
}

/** Exclusive per-session workers, with one shared bound on retained idle processes. */
export class WarmPool {
  private readonly entries = new Map<string, Entry>();
  private readonly reserved = new Set<string>();
  private readonly retiring = new Map<Entry, Promise<void>>();
  private readonly scopeEpochs = new Map<string, number>();
  private readonly sessionEpochs = new Map<string, number>();
  private idleOrder = 0;
  private readonly counters = new Map<string, { started: number; reused: number }>();
  private disposed = false;
  constructor(
    readonly idleTtlMs = 180000,
    readonly maxIdle = 6,
  ) {
    if (!Number.isFinite(idleTtlMs) || idleTtlMs < 0 || !Number.isInteger(maxIdle) || maxIdle < 0)
      throw new Error("Invalid warm worker limits.");
  }
  async acquire<T extends WarmWorker>(
    scope: string,
    session: string,
    kind: string,
    signature: string,
    create: () => T,
    signal: AbortSignal,
  ) {
    const key = this.key(scope, session, kind),
      epoch = this.scopeEpochs.get(scope) ?? 0,
      sessionEpoch = this.sessionEpochs.get(key) ?? 0;
    signal.throwIfAborted();
    if (this.disposed) throw new Error("The worker pool is closed.");
    if (this.reserved.has(key) || this.entries.get(key)?.busy)
      throw new HubError("SESSION_BUSY", "This native session already has an active worker.");
    this.reserved.add(key);
    try {
      let entry = this.entries.get(key);
      if (entry && (entry.signature !== signature || !entry.value.isAlive())) {
        await this.retire(entry);
        entry = undefined;
      }
      signal.throwIfAborted();
      if (
        this.disposed ||
        epoch !== (this.scopeEpochs.get(scope) ?? 0) ||
        sessionEpoch !== (this.sessionEpochs.get(key) ?? 0)
      )
        throw new Error("The worker's Agent or session was closed.");
      const reused = Boolean(entry);
      if (!entry) {
        entry = { key, scope, kind, signature, value: create(), busy: true, idleOrder: 0 };
        this.entries.set(key, entry);
      }
      let counts = this.counters.get(kind);
      if (!counts) {
        counts = { started: 0, reused: 0 };
        this.counters.set(kind, counts);
      }
      if (reused) counts.reused++;
      else counts.started++;
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.busy = true;
      const current = entry;
      let released = false;
      return {
        value: current.value as T,
        reused,
        release: async (keep = true) => {
          if (released) return;
          released = true;
          if (this.entries.get(key) !== current) {
            await current.closing;
            return;
          }
          current.busy = false;
          if (!keep || this.disposed || !current.value.isAlive() || !this.idleTtlMs || !this.maxIdle) {
            await this.retire(current);
            return;
          }
          current.idleOrder = ++this.idleOrder;
          current.timer = setTimeout(() => {
            void this.retire(current).catch(() => {});
          }, this.idleTtlMs);
          current.timer.unref();
          const idle = [...this.entries.values()]
            .filter((candidate) => !candidate.busy)
            .sort((a, b) => b.idleOrder - a.idleOrder);
          await Promise.all(idle.slice(this.maxIdle).map((candidate) => this.retire(candidate)));
        },
      };
    } finally {
      this.reserved.delete(key);
    }
  }
  private key(scope: string, session: string, kind: string) {
    return `${scope}\0${session}\0${kind}`;
  }
  private retire(entry: Entry) {
    if (entry.closing) return entry.closing;
    clearTimeout(entry.timer);
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    const closing = Promise.resolve().then(() => entry.value.close());
    entry.closing = closing;
    this.retiring.set(entry, closing);
    void closing.finally(() => this.retiring.delete(entry)).catch(() => {});
    return closing;
  }
  metrics(kind?: string) {
    const entries = [...this.entries.values()].filter((entry) => kind === undefined || entry.kind === kind);
    const counts = [...this.counters]
      .filter(([name]) => kind === undefined || name === kind)
      .map(([, value]) => value);
    return {
      active: entries.filter((entry) => entry.busy).length,
      idle: entries.filter((entry) => !entry.busy).length,
      closing: [...this.retiring.keys()].filter((entry) => kind === undefined || entry.kind === kind).length,
      idleTtlMs: this.idleTtlMs,
      maxIdle: this.maxIdle,
      started: counts.reduce((total, item) => total + item.started, 0),
      reused: counts.reduce((total, item) => total + item.reused, 0),
    };
  }
  async closeScope(scope: string) {
    this.scopeEpochs.set(scope, (this.scopeEpochs.get(scope) ?? 0) + 1);
    await Promise.allSettled(
      [...this.entries.values()].filter((entry) => entry.scope === scope).map((entry) => this.retire(entry)),
    );
    await Promise.allSettled(
      [...this.retiring].filter(([entry]) => entry.scope === scope).map(([, closing]) => closing),
    );
  }
  async closeSession(scope: string, session: string, kind: string) {
    const key = this.key(scope, session, kind);
    this.sessionEpochs.set(key, (this.sessionEpochs.get(key) ?? 0) + 1);
    const entry = this.entries.get(key);
    if (entry) await this.retire(entry);
    await Promise.allSettled(
      [...this.retiring].filter(([candidate]) => candidate.key === key).map(([, closing]) => closing),
    );
  }
  async dispose() {
    this.disposed = true;
    await Promise.allSettled([...this.entries.values()].map((entry) => this.retire(entry)));
    await Promise.allSettled([...this.retiring.values()]);
  }
}
