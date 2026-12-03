import { watch, type FSWatcher } from "chokidar";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { HubError } from "@agentdeck/protocol";
import { JsonlTail } from "../history/jsonl.js";
import { historySession, type NativeSession } from "../history/transcript.js";
import type { HistoryEvent } from "../types.js";
import { AntigravityClient } from "./client.js";
import { AntigravityHistoryDocument, historyModels, type NativeModelSelection } from "./history-document.js";

interface Document {
  metadata: NativeSession;
  content: AntigravityHistoryDocument;
  tail?: JsonlTail;
  path?: string;
  stamp?: string;
  pending: unknown[];
  artifacts: Map<string, string>;
  loading: Promise<void>;
}
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

/** File-tail projection, enriched with native IDs so desktop and Hub rounds remain the same conversation. */
export class AntigravityHistory {
  private readonly documents = new Map<string, Document>();
  private readonly listeners = new Map<string, (event: HistoryEvent) => void>();
  private readonly models = new Map<string, NativeModelSelection>();
  private readonly loads: Promise<void>[] = Array.from({ length: 4 }, () => Promise.resolve());
  private loadIndex = 0;
  private watcher?: FSWatcher;
  private controller?: AbortController;
  private client?: AntigravityClient;
  private ready: Promise<void> = Promise.resolve();
  private finishReady?: () => void;
  private refreshing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly changedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closing: Promise<void> = Promise.resolve();
  constructor(
    readonly home = process.env.AGENTDECK_ANTIGRAVITY_DATA_DIR ?? join(homedir(), ".gemini", "antigravity"),
  ) {}

  watch(instanceId: string, callback: (event: HistoryEvent) => void) {
    this.listeners.set(instanceId, callback);
    this.start();
    return () => {
      this.listeners.delete(instanceId);
      if (!this.listeners.size) this.stop();
    };
  }
  private publish(event: HistoryEvent) {
    for (const listener of this.listeners.values()) listener(event);
  }
  private valid(controller: AbortController) {
    return this.controller === controller && !controller.signal.aborted;
  }
  private start() {
    if (this.controller) return;
    const controller = (this.controller = new AbortController()),
      brain = join(this.home, "brain");
    this.ready = new Promise((resolveReady) => {
      this.finishReady = resolveReady;
    });
    const watcher = (this.watcher = watch(brain, {
      depth: 4,
      ignoreInitial: false,
      followSymlinks: false,
      ignorePermissionErrors: true,
      ignored: (path, stats) =>
        Boolean(stats?.isFile() && !(path.endsWith(".md") || /transcript(?:_full)?\.jsonl$/.test(path))),
    }));
    const changed = (path: string) => {
      if (!this.valid(controller)) return;
      const id = relative(brain, path).split(sep)[0];
      if (!id || !uuid.test(id)) return;
      clearTimeout(this.changedTimers.get(id));
      this.changedTimers.set(
        id,
        setTimeout(() => {
          this.changedTimers.delete(id);
          const document = this.documents.get(id);
          if (document)
            void this.enqueue(document, controller).catch((error) => this.diagnostic(error, controller));
          else void this.refresh(controller).catch((error) => this.diagnostic(error, controller));
        }, 40),
      );
    };
    watcher.on("add", changed).on("change", changed).on("unlink", changed).on("unlinkDir", changed);
    watcher.on("error", (error) => this.diagnostic(error, controller));
    const watchReady = new Promise<void>((resolveReady) => {
      watcher.once("ready", resolveReady);
      controller.signal.addEventListener("abort", () => resolveReady(), { once: true });
    });
    void Promise.all([watchReady, this.refresh(controller)])
      .catch((error) => this.diagnostic(error, controller))
      .finally(() => {
        if (this.valid(controller)) {
          this.finishReady?.();
          this.poll(controller);
        }
      });
  }
  private diagnostic(error: unknown, controller: AbortController) {
    if (this.valid(controller)) this.publish({ type: "diagnostic", message: (error as Error).message });
  }
  private poll(controller: AbortController) {
    if (!this.valid(controller)) return;
    this.timer = setTimeout(() => {
      void this.refresh(controller)
        .catch((error) => this.diagnostic(error, controller))
        .finally(() => this.poll(controller));
    }, 2500);
  }
  private refresh(controller: AbortController) {
    if (this.refreshing) return this.refreshing;
    const pending = this.catalog(controller);
    this.refreshing = pending;
    void pending
      .finally(() => {
        if (this.refreshing === pending) this.refreshing = undefined;
      })
      .catch(() => {});
    return pending;
  }
  private async catalog(controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    const client = await AntigravityClient.discover(signal, this.home);
    if (!this.valid(controller)) return;
    this.client = client;
    const [{ projectIds = [] }, { response: modelCatalog }] = await Promise.all([
      client.request("language-server", "ListProjects", {}, signal),
      client.request("language-server", "GetAvailableModels", {}, signal),
    ]);
    const { projects = {} } = projectIds.length
      ? await client.request("language-server", "ReadProjects", { ids: projectIds }, signal)
      : { projects: {} };
    if (!this.valid(controller)) return;
    for (const [wire, choice] of historyModels(modelCatalog ?? {})) this.models.set(wire, choice);
    const seen = new Set<string>(),
      pages = new Set<string>(),
      loading: Promise<void>[] = [];
    let pageToken = "";
    do {
      if (pages.has(pageToken))
        throw new HubError("ANTIGRAVITY_HISTORY_PAGE_LOOP", "Antigravity repeated its history page token.");
      pages.add(pageToken);
      // Match the native task list. Archived trajectories may have been removed by the provider.
      const page = await client.request(
        "conversations",
        "ListConversations",
        { pageSize: 100, pageToken },
        signal,
      );
      if (!this.valid(controller)) return;
      for (const conversation of page.conversations ?? []) {
        const id = conversation.id;
        if (typeof id !== "string" || !uuid.test(id)) continue;
        seen.add(id);
        const project = projects[conversation.metadata?.projectId],
          resources = project?.projectResources?.resources ?? [];
        const uri = resources
          .map((resource: any) => resource.folderUri ?? resource.gitFolder?.folderUri)
          .find((uri: unknown) => typeof uri === "string" && uri.startsWith("file:"));
        let cwd = "";
        if (uri) {
          try {
            cwd = fileURLToPath(uri);
          } catch {}
        }
        const metadata: NativeSession = {
          externalSessionId: id,
          title: conversation.annotations?.title || id,
          cwd,
          createdAt: conversation.metadata?.createTime ?? new Date(0).toISOString(),
          updatedAt:
            conversation.state?.updateTime ?? conversation.metadata?.createTime ?? new Date(0).toISOString(),
          status: /RUNNING|QUEUED|WAITING/.test(conversation.state?.runState ?? "") ? "running" : "idle",
        };
        let document = this.documents.get(id);
        const changed = !document || JSON.stringify(document.metadata) !== JSON.stringify(metadata);
        if (!document) {
          document = {
            metadata,
            content: new AntigravityHistoryDocument(id, metadata, this.models),
            pending: [],
            artifacts: new Map(),
            loading: Promise.resolve(),
          };
          this.documents.set(id, document);
        }
        document.metadata = metadata;
        if (changed || !document.path || document.pending.length)
          loading.push(this.enqueue(document, controller));
      }
      pageToken = page.nextPageToken ?? "";
    } while (pageToken);
    if (!this.valid(controller)) return;
    for (const [id] of this.documents)
      if (!seen.has(id)) {
        this.documents.delete(id);
        this.publish({ type: "removed", externalSessionId: id });
      }
    await Promise.all(loading);
    if (this.valid(controller)) {
      this.publish({ type: "recovered" });
      this.publish({ type: "changed" });
    }
  }
  private enqueue(document: Document, controller: AbortController) {
    const slot = this.loadIndex++ % this.loads.length;
    const task = this.loads[slot]!.catch(() => {}).then(() => {
      document.loading = document.loading.catch(() => {}).then(() => this.load(document, controller));
      return document.loading;
    });
    this.loads[slot] = task;
    return task;
  }
  private async load(document: Document, controller: AbortController) {
    const id = document.metadata.externalSessionId;
    if (!this.valid(controller) || !this.client) return;
    const directory = join(this.home, "brain", id),
      logs = join(directory, ".system_generated", "logs");
    let path: string | undefined, info: Awaited<ReturnType<typeof lstat>> | undefined;
    for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
      const candidate = join(logs, name),
        details = await lstat(candidate).catch(() => undefined);
      if (details?.isFile() && !details.isSymbolicLink()) {
        path = candidate;
        info = details;
        break;
      }
    }
    let changed = false;
    const stamp = info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` : undefined;
    if (path && (document.path !== path || document.stamp !== stamp || document.pending.length)) {
      if (document.path !== path) {
        document.path = path;
        document.tail = new JsonlTail(path);
        document.content = new AntigravityHistoryDocument(id, document.metadata, this.models);
        document.pending = [];
        document.artifacts.clear();
      }
      let batch;
      do {
        if (!this.valid(controller)) return;
        batch = await document.tail!.read();
        if (batch.reset) {
          document.content = new AntigravityHistoryDocument(id, document.metadata, this.models);
          document.pending = [];
          document.artifacts.clear();
        }
        document.pending.push(...batch.entries.map((row) => row.value));
        changed ||= batch.reset || batch.bytesRead > 0;
        if (batch.invalidLineOffsets.length)
          this.publish({
            type: "diagnostic",
            message: `Antigravity history contains a malformed record at byte ${batch.invalidLineOffsets[0]}.`,
          });
        await yieldLoop();
      } while (batch.hasMore);
      if (!this.valid(controller)) return;
      if (document.pending.length) {
        const firstChanged = document.pending.reduce<number>(
          (first, row: any) =>
            Number.isSafeInteger(row?.step_index) && row.step_index >= 0
              ? Math.min(first, row.step_index)
              : first,
          Number.MAX_SAFE_INTEGER,
        );
        const offset = Math.max(0, Math.min(document.content.bindingCount - 1, firstChanged));
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
        const [{ steps = [] }, conversation] = await Promise.all([
          this.client.request(
            "language-server",
            "GetCascadeTrajectorySteps",
            { cascadeId: id, stepOffset: offset },
            signal,
          ),
          this.client.request("conversations", "GetConversation", { conversationId: id }, signal),
        ]);
        if (!this.valid(controller)) return;
        if (conversation.state?.runState) {
          document.metadata = {
            ...document.metadata,
            updatedAt: conversation.state.updateTime ?? document.metadata.updatedAt,
            status: /RUNNING|QUEUED|WAITING/.test(conversation.state.runState) ? "running" : "idle",
          };
        }
        document.content.bind(steps, offset);
        let accepted = 0;
        for (const row of document.pending) {
          if (!document.content.accept(row)) break;
          accepted++;
          if (accepted % 100 === 0) await yieldLoop();
        }
        document.pending.splice(0, accepted);
        if (document.pending.length)
          throw new HubError(
            "ANTIGRAVITY_HISTORY_BINDING_PENDING",
            `Antigravity has not exposed an execution ID for conversation ${id}, native step ${(document.pending[0] as any)?.step_index}. Synchronization will retry.`,
          );
      }
      document.stamp = stamp;
    }
    if (!this.valid(controller)) return;
    const files = await readdir(directory).catch(() => []),
      artifacts = new Set<string>();
    for (const name of files) {
      if (!this.valid(controller)) return;
      if (!name.endsWith(".md") || basename(name) !== name) continue;
      const file = resolve(directory, name),
        details = await lstat(file).catch(() => undefined);
      if (!details?.isFile() || details.isSymbolicLink()) continue;
      artifacts.add(file);
      const version = `${details.ino}:${details.size}:${details.mtimeMs}`;
      if (document.artifacts.get(file) === version) continue;
      const text = await readArtifact(file);
      if (!this.valid(controller)) return;
      document.content.artifact(file, text, details.mtime.toISOString());
      document.artifacts.set(file, version);
      changed = true;
    }
    for (const file of document.artifacts.keys())
      if (!artifacts.has(file)) {
        document.content.artifact(file, undefined, new Date().toISOString());
        document.artifacts.delete(file);
        changed = true;
      }
    const before = JSON.stringify(document.content.transcript.metadata);
    document.content.settle(document.metadata);
    if (
      (changed || before !== JSON.stringify(document.content.transcript.metadata)) &&
      this.valid(controller)
    )
      this.publish({ type: "changed", externalSessionId: id });
  }
  async listSessions(instanceId: string) {
    await this.ready;
    return [...this.documents.keys()]
      .flatMap((id) => {
        const session = this.session(instanceId, id);
        return session ? [session] : [];
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  session(instanceId: string, id: string) {
    if (!this.listeners.has(instanceId)) return;
    const document = this.documents.get(id);
    return document && historySession(instanceId, document.content.transcript.metadata!);
  }
  async readSessionTurns(instanceId: string, id: string) {
    if (!this.listeners.has(instanceId)) return [];
    const document = this.documents.get(id),
      controller = this.controller;
    if (!document || !controller) return [];
    await this.enqueue(document, controller);
    return this.valid(controller) ? document.content.transcript.turns : [];
  }
  private stop() {
    const controller = this.controller;
    this.controller = undefined;
    controller?.abort(new Error("The Antigravity history instance was closed."));
    clearTimeout(this.timer);
    for (const timer of this.changedTimers.values()) clearTimeout(timer);
    this.changedTimers.clear();
    this.finishReady?.();
    this.ready = Promise.resolve();
    const watcher = this.watcher;
    this.watcher = undefined;
    this.closing = Promise.allSettled([this.closing, watcher?.close(), this.refreshing, ...this.loads]).then(
      () => {},
    );
    this.refreshing = undefined;
    this.client = undefined;
  }
  async dispose() {
    this.listeners.clear();
    this.stop();
    await this.closing;
  }
}

async function readArtifact(path: string) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (info.size > 16 * 1024 * 1024)
      throw new HubError(
        "ANTIGRAVITY_ARTIFACT_TOO_LARGE",
        "A native artifact exceeds the 16 MiB preview limit. Open it in Antigravity.",
      );
    const bytes = Buffer.allocUnsafe(info.size + 1),
      { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > info.size)
      throw new HubError(
        "ANTIGRAVITY_ARTIFACT_CHANGING",
        "The native artifact changed while it was being read. Synchronization will retry.",
      );
    return bytes.subarray(0, bytesRead).toString("utf8");
  } finally {
    await file.close();
  }
}
