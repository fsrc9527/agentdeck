import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactPublicText } from "@agentdeck/protocol/node";
import { JsonlTail, sourceRevision } from "../history/jsonl.js";
import { historySession, Transcript, type NativeSession } from "../history/transcript.js";
import type { HistoryEvent, HistoryScope, NativeHistoryRead } from "../types.js";
import { currentAccountId, projectDirectory } from "./desktop.js";
import { configDirectory } from "./sidecar.js";

const directoryOf = (cwd: string) => join(configDirectory, "projects", projectDirectory(cwd));
const transcriptPath = (cwd: string, id: string) => join(directoryOf(cwd), id + ".jsonl");
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-z\d][a-z\d_-]{0,127}$/i.test(id);
const timestamp = (value: unknown, fallback: string) => {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && Math.abs(time) < 8640000000000000 ? new Date(time).toISOString() : fallback;
};
function messageText(content: unknown) {
  if (typeof content === "string") return redactPublicText(content);
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part) => ["input_text", "output_text", "text"].includes(part?.type) && typeof part.text === "string",
    )
    .map((part) => redactPublicText(part.text))
    .join("");
}
interface Document {
  tail: JsonlTail;
  transcript: Transcript;
  current?: string;
}
interface Entry {
  metadata: NativeSession;
  path: string;
}
interface Subscription {
  scope: HistoryScope;
  account?: string;
  entries: Map<string, Entry>;
  receipts: Map<string, string>;
  documents: Map<string, Document>;
  change: (event: HistoryEvent) => void;
}

export class WorkBuddyHistory {
  private readonly subscriptions = new Map<string, Subscription>();
  watch(instanceId: string, change: Subscription["change"], scope: HistoryScope) {
    this.subscriptions.set(instanceId, {
      change,
      scope,
      entries: new Map(),
      receipts: new Map(),
      documents: new Map(),
    });
    return () => {
      this.subscriptions.delete(instanceId);
    };
  }
  updateScope(instanceId: string, scope: HistoryScope) {
    const sub = this.subscriptions.get(instanceId);
    if (sub) sub.scope = scope;
  }
  dispose() {
    this.subscriptions.clear();
  }
  async listSessions(instanceId: string) {
    const sub = this.subscriptions.get(instanceId);
    if (!sub) return [];
    let account: string;
    try {
      account = currentAccountId();
    } catch {
      return [];
    }
    if (sub.account !== account) {
      for (const id of sub.entries.keys()) sub.change({ type: "removed", externalSessionId: id });
      sub.entries.clear();
      sub.documents.clear();
      sub.receipts.clear();
      sub.account = account;
    }
    const path = join(configDirectory, "workbuddy.db"),
      stat = await lstat(path).catch(() => undefined);
    if (this.subscriptions.get(instanceId) !== sub || !stat?.isFile() || stat.isSymbolicLink()) return [];
    const db = new DatabaseSync(path, { readOnly: true });
    const matches = sub.scope.workspaceCwd?.replaceAll("\\", "/").toLowerCase() ?? null;
    try {
      const rows = db
        .prepare(
          `SELECT id,cwd,title,status,model,created_at,updated_at FROM sessions
        WHERE user_id=? AND transport='local' AND deleted_at IS NULL AND lower(status)<>'archived'
        AND (? IS NULL OR lower(replace(cwd,char(92),'/'))=?) ORDER BY updated_at DESC LIMIT 48`,
        )
        .all(account, matches, matches);
      sub.entries = new Map(
        rows.flatMap((row) => {
          if (!validId(row.id) || typeof row.cwd !== "string") return [];
          const at = new Date(0).toISOString();
          const meta: NativeSession = {
            externalSessionId: row.id,
            cwd: row.cwd,
            title: redactPublicText(String(row.title || row.id)),
            createdAt: timestamp(row.created_at, at),
            updatedAt: timestamp(row.updated_at, at),
            status: row.status === "running" ? "running" : "idle",
            model: typeof row.model === "string" ? row.model : undefined,
          };
          return [[row.id, { metadata: meta, path: transcriptPath(row.cwd, row.id) }]];
        }),
      );
      return [...sub.entries.values()].map((entry) => historySession(instanceId, entry.metadata));
    } finally {
      db.close();
    }
  }
  async readNativeHistory(instanceId: string, id: string): Promise<NativeHistoryRead | undefined> {
    const sub = this.subscriptions.get(instanceId),
      entry = sub?.entries.get(id);
    if (!sub || !entry) return;
    const active = () => this.subscriptions.get(instanceId) === sub && sub.entries.get(id) === entry;
    const info = await lstat(entry.path).catch(() => undefined);
    if (!active() || !info?.isFile() || info.isSymbolicLink()) return;
    const signature = JSON.stringify([sourceRevision(info), entry.metadata]),
      metadata = historySession(instanceId, entry.metadata);
    const invalidate = () => {
      sub.documents.delete(id);
      sub.receipts.delete(id);
    };
    if (sub.receipts.get(id) === signature)
      return {
        metadata,
        turns: [],
        complete: false,
        unchanged: true,
        acknowledge: async () => {},
        invalidate,
      };
    let document = sub.documents.get(id);
    if (!document || document.tail.path !== entry.path)
      document = { tail: new JsonlTail(entry.path), transcript: new Transcript("workbuddy", id) };
    document.transcript.metadata = { ...entry.metadata };
    for (;;) {
      const batch = await document.tail.read();
      if (!active()) {
        invalidate();
        return;
      }
      if (batch.reset) {
        document.transcript = new Transcript("workbuddy", id);
        document.transcript.metadata = { ...entry.metadata };
        document.current = undefined;
      }
      for (const item of batch.entries) {
        const row = item.value as {
          type?: string;
          role?: string;
          id?: string;
          content?: unknown;
          timestamp?: string | number;
        };
        if (
          row?.type !== "message" ||
          (row.role !== "user" && row.role !== "assistant") ||
          typeof row.id !== "string"
        )
          continue;
        const text = messageText(row.content);
        if (!text) continue;
        const at = timestamp(row.timestamp, entry.metadata.updatedAt);
        if (row.role === "user") {
          document.current = row.id;
          document.transcript.begin(row.id);
        }
        if (!document.current) continue;
        document.transcript.message(row.role, row.id, text, at);
        if (row.role === "assistant")
          document.transcript.finish(entry.metadata.status === "running" ? "running" : "succeeded", at);
      }
      if (!batch.hasMore) break;
    }
    if (document.current && entry.metadata.status !== "running")
      document.transcript.finish("succeeded", entry.metadata.updatedAt);
    sub.documents.delete(id);
    sub.documents.set(id, document);
    if (sub.documents.size > 12) sub.documents.delete(sub.documents.keys().next().value!);
    return {
      metadata,
      turns: document.transcript.turns,
      complete: true,
      unchanged: false,
      acknowledge: async () => {
        if (active()) sub.receipts.set(id, signature);
      },
      invalidate,
    };
  }
  async readSessionTurns(instanceId: string, id: string) {
    return (await this.readNativeHistory(instanceId, id))?.turns ?? [];
  }
}

export async function workBuddyUserTurn(cwd: string, id: string, prompt: string, startedAt: number) {
  if (!validId(id)) return;
  const path = transcriptPath(cwd, id),
    info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.isSymbolicLink()) return;
  const source = new JsonlTail(path),
    expected = redactPublicText(prompt).trim();
  let matches = new Set<string>(),
    more: boolean;
  do {
    const batch = await source.read();
    if (batch.reset) matches = new Set();
    more = batch.hasMore;
    for (const item of batch.entries) {
      const row = item.value as any;
      if (
        row?.type === "message" &&
        row.role === "user" &&
        typeof row.id === "string" &&
        Date.parse(timestamp(row.timestamp, "")) >= startedAt - 1000 &&
        messageText(row.content).trim() === expected
      )
        matches.add(row.id);
    }
  } while (more);
  if (matches.size === 1) return matches.values().next().value;
}
