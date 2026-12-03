import { homedir } from "node:os";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { JsonlTail, sourceRevision } from "../history/jsonl.js";
import { historySession, type NativeSession } from "../history/transcript.js";
import type { HistoryEvent, HistoryScope, NativeHistoryRead } from "../types.js";
import { ClaudeHistoryDocument } from "./history-document.js";

const nativeId = /^([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\.jsonl$/i;
const recentProjects = 12,
  recentSessions = 64,
  residentBodies = 16;
interface Entry {
  id: string;
  path: string;
  stamp: string;
  modified: number;
  metadata?: NativeSession;
}
interface Body {
  tail: JsonlTail;
  document: ClaudeHistoryDocument;
  ready?: Promise<void>;
}
interface Subscription {
  scope: HistoryScope;
  listener: (event: HistoryEvent) => void;
  entries: Map<string, Entry>;
  receipts: Map<string, string>;
}

export function claudeProjectDirectory(profile: string, cwd: string) {
  return join(profile, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
}
function samePath(one: string, two: string) {
  const a = resolve(one),
    b = resolve(two);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function directories(path: string) {
  return readdir(path, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

/** Catalog recent project logs, then tail each public session as it is imported. */
export class ClaudeHistory {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly bodies = new Map<string, Body>();
  constructor(
    readonly profile = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    private readonly provider = "claude-code",
  ) {}

  watch(instanceId: string, listener: (event: HistoryEvent) => void, scope: HistoryScope) {
    const subscription = { scope, listener, entries: new Map(), receipts: new Map() };
    this.subscriptions.set(instanceId, subscription);
    return () => {
      if (this.subscriptions.get(instanceId) === subscription) this.subscriptions.delete(instanceId);
      if (!this.subscriptions.size) this.bodies.clear();
    };
  }
  updateScope(instanceId: string, scope: HistoryScope) {
    const subscription = this.subscriptions.get(instanceId);
    if (subscription) subscription.scope = scope;
  }
  async dispose() {
    this.subscriptions.clear();
    this.bodies.clear();
  }
  private async projects(sub: Subscription, active: () => boolean) {
    if (sub.scope.workspaceCwd) return [claudeProjectDirectory(this.profile, sub.scope.workspaceCwd)];
    const base = join(this.profile, "projects"),
      entries = await directories(base);
    const ranked: Array<{ path: string; modified: number }> = [];
    for (const entry of entries) {
      if (!active()) return [];
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const path = join(base, entry.name),
        info = await lstat(path).catch(() => null);
      if (info?.isDirectory() && !info.isSymbolicLink()) ranked.push({ path, modified: info.mtimeMs });
    }
    return ranked
      .sort((a, b) => b.modified - a.modified)
      .slice(0, recentProjects)
      .map((entry) => entry.path);
  }
  async listSessions(instanceId: string) {
    const sub = this.subscriptions.get(instanceId);
    if (!sub) return [];
    const active = () => this.subscriptions.get(instanceId) === sub;
    const catalog: Entry[] = [];
    for (const project of await this.projects(sub, active)) {
      if (!active()) return [];
      const directory = await lstat(project).catch(() => null);
      if (!directory?.isDirectory() || directory.isSymbolicLink()) continue;
      for (const entry of await directories(project)) {
        if (!active()) return [];
        const id = nativeId.exec(entry.name)?.[1];
        if (!id || !entry.isFile() || entry.isSymbolicLink()) continue;
        const path = join(project, entry.name),
          info = await lstat(path).catch(() => null);
        if (!info?.isFile() || info.isSymbolicLink()) continue;
        catalog.push({ id, path, stamp: sourceRevision(info), modified: info.mtimeMs });
      }
    }
    catalog.sort((a, b) => b.modified - a.modified);
    const next = new Map<string, Entry>();
    const owned = new Set(sub.scope.externalSessionIds);
    for (const entry of catalog) {
      if (!active()) return [];
      if (
        next.has(entry.id) ||
        (!sub.scope.workspaceCwd && next.size >= recentSessions && !owned.has(entry.id))
      )
        continue;
      const previous = sub.entries.get(entry.id);
      if (previous?.stamp === entry.stamp) entry.metadata = previous.metadata;
      else {
        const header = await new JsonlTail(entry.path, 64 * 1024).read();
        if (!active()) return [];
        const document = new ClaudeHistoryDocument(entry.id, this.provider);
        for (const row of header.entries) document.accept(row.value, row.byteOffset);
        entry.metadata = document.transcript.metadata;
      }
      if (!entry.metadata) continue;
      if (sub.scope.workspaceCwd && !samePath(entry.metadata.cwd, sub.scope.workspaceCwd)) continue;
      next.set(entry.id, entry);
    }
    if (!active()) return [];
    const discovered = new Set(catalog.map((entry) => entry.path));
    for (const [id, entry] of sub.entries)
      if (!next.has(id) && !discovered.has(entry.path)) {
        // A project can fall out of the recent set without its history being deleted.
        const info = await lstat(entry.path).catch(() => null);
        if (!active()) return [];
        if (!info) {
          sub.receipts.delete(id);
          this.bodies.delete(entry.path);
          sub.listener({ type: "removed", externalSessionId: id });
        }
      }
    sub.entries = next;
    return [...next.values()].map((entry) =>
      historySession(instanceId, { ...entry.metadata!, updatedAt: new Date(entry.modified).toISOString() }),
    );
  }
  session(instanceId: string, id: string) {
    const metadata = this.subscriptions.get(instanceId)?.entries.get(id)?.metadata;
    return metadata && historySession(instanceId, metadata);
  }
  private async body(instanceId: string, sub: Subscription, entry: Entry) {
    const active = () => this.subscriptions.get(instanceId) === sub;
    const body = this.bodies.get(entry.path) ?? {
      tail: new JsonlTail(entry.path, 64 * 1024),
      document: new ClaudeHistoryDocument(entry.id, this.provider),
    };
    this.bodies.delete(entry.path);
    this.bodies.set(entry.path, body);
    if (this.bodies.size > residentBodies) {
      const idle = [...this.bodies.entries()].find(
        ([path, candidate]) => path !== entry.path && !candidate.ready,
      );
      if (idle) this.bodies.delete(idle[0]);
    }
    if (!body.ready)
      body.ready = (async () => {
        let batch;
        do {
          if (!active()) return;
          batch = await body.tail.read();
          if (!active()) return;
          if (batch.reset) body.document = new ClaudeHistoryDocument(entry.id, this.provider);
          for (const [index, row] of batch.entries.entries()) {
            body.document.accept(row.value, row.byteOffset);
            if (index % 100 === 99) {
              await yieldLoop();
              if (!active()) return;
            }
          }
          if (batch.invalidLineOffsets.length)
            sub.listener({ type: "diagnostic", message: "原生会话记录包含无法解析的行。" });
          if (batch.hasMore) await yieldLoop();
        } while (batch.hasMore);
      })().finally(() => {
        body.ready = undefined;
      });
    await body.ready;
    if (!active()) {
      // Never reuse a cursor whose parsed batch was interrupted on close.
      if (this.bodies.get(entry.path) === body) this.bodies.delete(entry.path);
      return undefined;
    }
    const metadata = body.document.transcript.metadata;
    if (!metadata || (sub.scope.workspaceCwd && !samePath(metadata.cwd, sub.scope.workspaceCwd)))
      return undefined;
    entry.metadata = metadata;
    return body;
  }
  async readNativeHistory(instanceId: string, id: string): Promise<NativeHistoryRead | undefined> {
    const sub = this.subscriptions.get(instanceId),
      entry = sub?.entries.get(id);
    if (!sub || !entry?.metadata) return;
    const seen = sub.receipts.get(id),
      metadata = historySession(instanceId, entry.metadata);
    if (seen === entry.stamp)
      return {
        metadata,
        complete: false,
        unchanged: true,
        turns: [],
        async acknowledge() {},
        invalidate: () => sub.receipts.delete(id),
      };
    const body = await this.body(instanceId, sub, entry);
    if (!body) return;
    const stamp = body.tail.revision ?? entry.stamp;
    return {
      metadata: historySession(instanceId, entry.metadata),
      complete: true,
      unchanged: false,
      turns: body.document.transcript.turns,
      acknowledge: async () => {
        if (this.subscriptions.get(instanceId) === sub) sub.receipts.set(id, stamp);
      },
      invalidate: () => {
        sub.receipts.delete(id);
        this.bodies.delete(entry.path);
      },
    };
  }
  async readSessionTurns(instanceId: string, id: string) {
    const sub = this.subscriptions.get(instanceId),
      entry = sub?.entries.get(id);
    if (!sub || !entry) return [];
    const body = await this.body(instanceId, sub, entry);
    return body?.document.transcript.turns ?? [];
  }
}
