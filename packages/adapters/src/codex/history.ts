import { watch, type FSWatcher } from "chokidar";
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { JsonlTail, sourceRevision, type JsonlCheckpoint } from "../history/jsonl.js";
import { historySession, type NativeSession } from "../history/transcript.js";
import type { HistoryEvent, NativeHistoryCache, NativeHistoryRead } from "../types.js";
import { CodexHistoryDocument, type CodexDocumentState } from "./history-document.js";

interface Document {
  path: string;
  key: string;
  metadata?: NativeSession;
  revision?: string;
  tail?: JsonlTail;
  content?: CodexHistoryDocument;
  loading: Promise<void>;
  readSequence: number;
  invalidated?: boolean;
}
interface Checkpoint {
  cursor: JsonlCheckpoint;
  document: CodexDocumentState;
}
const cacheVersion = 1;
const sessionId = /-([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\.jsonl$/i;
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The catalogue reads headers only. Public bodies are materialized one session at a time. */
export class CodexHistory {
  private watcher: FSWatcher | undefined;
  private ready: Promise<void> = Promise.resolve();
  private finishReady: (() => void) | undefined;
  private readonly documents = new Map<string, Document>();
  private readonly listeners = new Map<string, (event: HistoryEvent) => void>();
  private readonly titles = new Map<string, { title: string; updatedAt: string }>();
  private index: JsonlTail;
  private indexLoading: Promise<void> = Promise.resolve();
  private epoch = 0;
  private readonly loads: Promise<void>[] = Array.from({ length: 4 }, () => Promise.resolve());
  private nextLoad = 0;
  private closing: Promise<void> = Promise.resolve();
  private startingEpoch: number | undefined;
  private cache: NativeHistoryCache | undefined;
  private readonly counters = {
    headerBytesRead: 0,
    bodyBytesRead: 0,
    cacheHits: 0,
    checkpointRestores: 0,
    fullParses: 0,
  };
  constructor(readonly home = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
    this.index = new JsonlTail(join(home, "session_index.jsonl"));
  }
  configureHistoryCache(cache: NativeHistoryCache) {
    this.cache = cache;
  }
  metrics() {
    return {
      ...this.counters,
      catalogSessions: this.documents.size,
      loadedBodies: [...this.documents.values()].filter((document) => document.content).length,
    };
  }

  watch(instanceId: string, onEvent: (event: HistoryEvent) => void) {
    this.listeners.set(instanceId, onEvent);
    this.start();
    return () => {
      this.listeners.delete(instanceId);
      if (!this.listeners.size) this.stop();
    };
  }
  private stop() {
    this.epoch++;
    this.startingEpoch = undefined;
    this.finishReady?.();
    this.finishReady = undefined;
    if (this.watcher) {
      const watcher = this.watcher;
      this.watcher = undefined;
      this.closing = Promise.all([this.closing, watcher.close()]).then(() => {});
    }
    this.documents.clear();
    this.titles.clear();
    this.index = new JsonlTail(join(this.home, "session_index.jsonl"));
    this.ready = Promise.resolve();
  }
  private publish(event: HistoryEvent) {
    for (const listener of this.listeners.values()) listener(event);
  }
  private start() {
    if (this.watcher || this.startingEpoch === this.epoch) return;
    const epoch = ++this.epoch;
    this.startingEpoch = epoch;
    // Chokidar shares native watches. Finish releasing the old watch before
    // creating a replacement, including an immediate close/reopen sequence.
    this.ready = this.closing
      .then(
        () =>
          new Promise<void>((resolveReady) => {
            if (epoch !== this.epoch) {
              resolveReady();
              return;
            }
            this.finishReady = resolveReady;
            this.createWatcher(epoch, resolveReady);
          }),
      )
      .finally(() => {
        if (this.startingEpoch === epoch) this.startingEpoch = undefined;
      });
  }
  private createWatcher(epoch: number, resolveReady: () => void) {
    const watcher = (this.watcher = watch(
      [join(this.home, "sessions"), join(this.home, "session_index.jsonl")],
      {
        ignoreInitial: true,
        persistent: true,
        followSymlinks: false,
        ignorePermissionErrors: true,
        depth: 4,
        ignored: (path, stats) => Boolean(stats?.isFile() && !path.endsWith(".jsonl")),
      },
    ));
    const pending = new Set<Promise<void>>(),
      seen = new Set<string>();
    const changed = (path: string) => {
      if (epoch !== this.epoch) return;
      seen.add(path);
      const task = this.enqueue(path, epoch);
      pending.add(task);
      void task.finally(() => pending.delete(task));
    };
    watcher
      .on("add", changed)
      .on("change", changed)
      .on("unlink", (path) => {
        if (epoch !== this.epoch) return;
        const id = sessionId.exec(basename(path))?.[1];
        if (id && this.documents.get(id)?.path === path) {
          this.documents.delete(id);
          this.publish({ type: "removed", externalSessionId: id });
        }
      });
    watcher.once("ready", () => {
      void (async () => {
        // An explicit bounded catalogue also covers rapid watcher replacement;
        // it does not depend on delivery of synthetic initial "add" events.
        await this.discover(epoch, changed);
        changed(join(this.home, "session_index.jsonl"));
        await Promise.all([...pending]);
        if (epoch === this.epoch)
          for (const [id, document] of this.documents)
            if (!seen.has(document.path)) {
              this.documents.delete(id);
              this.publish({ type: "removed", externalSessionId: id });
            }
      })()
        .catch((error) => {
          if (epoch === this.epoch) this.publish({ type: "diagnostic", message: (error as Error).message });
        })
        .finally(resolveReady);
    });
    watcher.on("error", (error) => {
      if (epoch === this.epoch) this.publish({ type: "diagnostic", message: (error as Error).message });
    });
  }
  private async discover(
    epoch: number,
    changed: (path: string) => void,
    directory = join(this.home, "sessions"),
    depth = 0,
  ): Promise<void> {
    if (epoch !== this.epoch) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    for (const entry of entries) {
      if (epoch !== this.epoch) return;
      const path = join(directory, entry.name);
      if (entry.isDirectory() && depth < 4) await this.discover(epoch, changed, path, depth + 1);
      else if (entry.isFile() && sessionId.test(entry.name)) changed(path);
    }
  }
  private enqueue(path: string, epoch: number) {
    const slot = this.nextLoad++ % this.loads.length;
    const task = this.loads[slot]!.then(() => this.catalogue(path, epoch)).catch((error) => {
      if (epoch === this.epoch) this.publish({ type: "diagnostic", message: (error as Error).message });
    });
    this.loads[slot] = task;
    return task;
  }
  private async serialized<T>(target: Document, action: () => Promise<T>): Promise<T> {
    const work = target.loading.catch(() => {}).then(action);
    target.loading = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  private async catalogue(path: string, epoch: number) {
    if (epoch !== this.epoch) return;
    if (resolve(path) === resolve(this.home, "session_index.jsonl")) {
      this.indexLoading = this.indexLoading
        .catch(() => {})
        .then(async () => {
          let batch,
            changed = false;
          do {
            if (epoch !== this.epoch) return;
            batch = await this.index.read();
            if (epoch !== this.epoch) return;
            if (batch.reset) this.titles.clear();
            changed ||= batch.reset || batch.bytesRead > 0;
            for (const row of batch.entries) {
              const value = row.value as any;
              if (typeof value?.id === "string" && typeof value?.thread_name === "string")
                this.titles.set(value.id, { title: value.thread_name, updatedAt: value.updated_at });
            }
            await yieldLoop();
          } while (batch.hasMore);
          if (changed && epoch === this.epoch) this.publish({ type: "changed" });
        });
      await this.indexLoading;
      return;
    }
    const id = sessionId.exec(basename(path))?.[1];
    if (!id) return;
    let document = this.documents.get(id);
    if (!document || document.path !== path) {
      const canonical = resolve(path),
        key = fingerprint(["codex", process.platform === "win32" ? canonical.toLowerCase() : canonical]);
      document = { path, key, loading: Promise.resolve(), readSequence: 0 };
      this.documents.set(id, document);
    }
    const target = document;
    await this.serialized(target, async () => {
      const revision = sourceRevision(await stat(path));
      if (epoch !== this.epoch) return;
      const changed = target.revision !== revision;
      target.revision = revision;
      if (!target.metadata) {
        target.metadata = this.cache?.entry(target.key, cacheVersion)?.metadata;
        if (!target.metadata) {
          const header = new JsonlTail(path, 64 * 1024),
            parser = new CodexHistoryDocument(id);
          let batch;
          do {
            batch = await header.read();
            this.counters.headerBytesRead += batch.bytesRead;
            for (const row of batch.entries) {
              parser.accept(row.value, row.byteOffset);
              if (parser.transcript.metadata) break;
            }
            if (parser.transcript.metadata) {
              target.metadata = { ...parser.transcript.metadata };
              break;
            }
            await yieldLoop();
          } while (batch.hasMore && epoch === this.epoch);
        }
      }
      if (changed && epoch === this.epoch && target.metadata)
        this.publish({ type: "changed", externalSessionId: id });
    });
  }
  async listSessions(instanceId: string) {
    await this.ready;
    if (!this.watcher || !this.listeners.has(instanceId)) return [];
    const epoch = this.epoch,
      pending: Promise<void>[] = [];
    await this.discover(epoch, (path) => {
      pending.push(this.enqueue(path, epoch));
    });
    pending.push(this.enqueue(join(this.home, "session_index.jsonl"), epoch));
    await Promise.all(pending);
    if (epoch !== this.epoch || !this.listeners.has(instanceId)) return [];
    return [...this.documents.keys()]
      .flatMap((id) => {
        const session = this.session(instanceId, id);
        return session ? [session] : [];
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  private metadata(instanceId: string, metadata: NativeSession) {
    const title = this.titles.get(metadata.externalSessionId);
    return historySession(instanceId, {
      ...metadata,
      title: title?.title ?? metadata.title,
      updatedAt:
        title?.updatedAt && title.updatedAt > metadata.updatedAt ? title.updatedAt : metadata.updatedAt,
    });
  }
  session(instanceId: string, id: string) {
    if (!this.listeners.has(instanceId)) return;
    const metadata = this.documents.get(id)?.metadata;
    return metadata ? this.metadata(instanceId, metadata) : undefined;
  }
  async readNativeHistory(
    instanceId: string,
    id: string,
    incremental = true,
  ): Promise<NativeHistoryRead | undefined> {
    await this.ready;
    if (!this.listeners.has(instanceId)) return;
    const target = this.documents.get(id);
    if (!target) return;
    return this.serialized(target, async () => {
      if (target.invalidated) {
        target.content = undefined;
        target.tail = undefined;
        target.invalidated = false;
      }
      const cache = this.cache,
        entry = cache?.entry(target.key, cacheVersion),
        receipt = cache?.receipt(instanceId, target.key);
      const observed = sourceRevision(await stat(target.path));
      const invalidate = () => {
        cache?.invalidate(target.key);
        target.invalidated = true;
      };
      if (incremental && entry?.sourceRevision === observed && receipt?.sourceRevision === observed) {
        this.counters.cacheHits++;
        const metadata = this.metadata(instanceId, entry.metadata),
          metadataFingerprint = fingerprint(metadata);
        target.metadata = { ...entry.metadata };
        target.revision = observed;
        return {
          metadata,
          turns: [],
          complete: false,
          unchanged: receipt.metadataFingerprint === metadataFingerprint,
          invalidate,
          acknowledge: async (sessionId: string) => {
            await cache!.acknowledge({
              key: target.key,
              instanceId,
              sessionId,
              sourceRevision: observed,
              metadataFingerprint,
            });
          },
        };
      }
      let base: Map<string, string> | undefined;
      if (!target.content || !target.tail) {
        const saved = entry && ((await cache?.load(target.key)) as Checkpoint | undefined);
        target.content = new CodexHistoryDocument(id);
        target.tail = new JsonlTail(target.path);
        let restored = false;
        if (saved)
          try {
            target.content.restore(saved.document);
            target.tail.restore(saved.cursor);
            restored = true;
            this.counters.checkpointRestores++;
            if (incremental && receipt?.sourceRevision === entry?.sourceRevision)
              base = new Map(
                target.content.transcript.turns.map((turn) => [
                  `${turn.externalTurnId}:${turn.role}`,
                  turn.revision,
                ]),
              );
          } catch {
            invalidate();
            target.content = new CodexHistoryDocument(id);
            target.tail = new JsonlTail(target.path);
            target.invalidated = false;
          }
        if (!restored) this.counters.fullParses++;
      }
      const epoch = this.epoch;
      let batch;
      do {
        if (epoch !== this.epoch || !this.listeners.has(instanceId)) return;
        batch = await target.tail.read();
        this.counters.bodyBytesRead += batch.bytesRead;
        if (batch.reset) {
          target.content = new CodexHistoryDocument(id);
          base = undefined;
          this.counters.fullParses++;
        }
        for (let index = 0; index < batch.entries.length; index++) {
          const row = batch.entries[index]!;
          target.content.accept(row.value, row.byteOffset);
          if (index % 100 === 99) await yieldLoop();
        }
        if (batch.invalidLineOffsets.length)
          this.publish({
            type: "diagnostic",
            message: `Codex history contains a malformed record at byte ${batch.invalidLineOffsets[0]}.`,
          });
        await yieldLoop();
      } while (batch.hasMore);
      const content = target.content,
        rawMetadata = content.transcript.metadata,
        revision = target.tail.revision,
        cursor = target.tail.checkpointState();
      if (!rawMetadata || !revision || !cursor) return;
      target.metadata = { ...rawMetadata };
      target.revision = revision;
      // Capture before the Hub yields during SQLite import. Other instances may read the same file.
      const state = content.snapshot(),
        sequence = ++target.readSequence,
        ticket = cache?.reserve();
      const metadata = this.metadata(instanceId, rawMetadata),
        metadataFingerprint = fingerprint(metadata);
      const turns = content.transcript.turns
        .filter((turn) => base?.get(`${turn.externalTurnId}:${turn.role}`) !== turn.revision)
        .map((turn) => ({
          ...turn,
          toolSteps: turn.toolSteps.map((step) => ({ ...step })),
          touchedFiles: [...turn.touchedFiles],
        }));
      return {
        metadata,
        turns,
        complete: base === undefined,
        unchanged: false,
        invalidate,
        acknowledge: async (sessionId: string) => {
          if (!cache) return;
          for (const [group, item] of state.transcript.groups)
            item.tools = item.tools.map((step) => {
              const reference = cache.reference(sessionId, group, step) ?? step.outputRef;
              if (!reference) return step;
              const { outputFull, ...rest } = step;
              return {
                ...rest,
                outputPreview: step.outputPreview ?? outputFull?.slice(0, 500),
                error: step.error?.slice(0, 200),
                outputRef: reference,
              };
            });
          const references = state.transcript.groups.flatMap(([, item]) =>
            item.tools.flatMap((step) => (step.outputRef ? [step.outputRef] : [])),
          );
          await cache.acknowledge({
            key: target.key,
            instanceId,
            sessionId,
            sourceRevision: revision,
            metadataFingerprint,
            save: {
              version: cacheVersion,
              ticket: ticket!,
              metadata: state.transcript.metadata!,
              checkpoint: { cursor, document: state },
              references,
            },
          });
          if (sequence === target.readSequence && target.content === content) {
            target.content = undefined;
            target.tail = undefined;
          }
        },
      };
    });
  }
  async readSessionTurns(instanceId: string, id: string) {
    return (await this.readNativeHistory(instanceId, id, false))?.turns ?? [];
  }
  async dispose() {
    const running = [...this.documents.values()].map((document) => document.loading);
    this.listeners.clear();
    this.epoch++;
    this.finishReady?.();
    await Promise.all([this.watcher?.close(), this.closing, ...this.loads, ...running]);
    this.watcher = undefined;
    this.documents.clear();
    this.titles.clear();
  }
}
