import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NormalizedToolStep } from "@agentdeck/protocol";
import { redactPublicText } from "@agentdeck/protocol/node";
import { historySession, Transcript, toolKind, type NativeSession } from "./transcript.js";
import type { HistoryEvent, HistoryScope, HistoryTurn, NativeHistoryRead } from "../types.js";

type Layout = {
  sessions: "session" | "session_v2";
  messages: "message" | "session_message";
  parts?: "part" | "session_part";
};
interface CatalogEntry {
  layout: Layout;
  metadata: NativeSession;
}
interface SourceRow {
  id: string;
  data: string;
  time_created: number;
  time_updated: number;
  seq?: number;
  type?: string;
}
interface PartRow extends SourceRow {
  message_id: string;
  ordinal?: number;
  call_id?: string;
}
interface Stream<T extends SourceRow> {
  count: number;
  updated: number;
  rows: Map<string, T>;
}
interface Document {
  messages: Stream<SourceRow>;
  parts: Stream<PartRow>;
  signature?: string;
  turns: HistoryTurn[];
}
interface RecordObject {
  [key: string]: any;
}

const date = (milliseconds: number) =>
  new Date(Number.isFinite(milliseconds) ? milliseconds : 0).toISOString();
const empty = <T extends SourceRow>(): Stream<T> => ({ count: 0, updated: -1, rows: new Map() });
function decode(text: string): RecordObject {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
const safe = (value: unknown) => (typeof value === "string" ? redactPublicText(value) : undefined);
function modelOf(data: RecordObject) {
  const model = data.model;
  const provider = model?.providerID ?? data.providerID ?? data.providerId,
    name = model?.id ?? model?.modelID ?? data.modelID ?? data.modelId;
  return {
    model: typeof name === "string" ? (provider ? provider + "/" + name : name) : undefined,
    effort:
      typeof model?.variant === "string"
        ? model.variant
        : typeof data.variant === "string"
          ? data.variant
          : undefined,
  };
}
function toolOutput(value: unknown): string | undefined {
  if (typeof value === "string") return safe(value);
  if (Array.isArray(value))
    return value
      .filter((part) => part?.type === "text")
      .map((part) => safe(part.text) ?? "")
      .join("\n");
  return undefined;
}
function toolPart(id: string, part: RecordObject): NormalizedToolStep | undefined {
  const name = safe(part.tool ?? part.name),
    state = part.state;
  if (!name || !state || typeof state !== "object") return;
  const status =
    state.status === "error" || state.status === "failed"
      ? "error"
      : state.status === "completed" || state.status === "success" || state.status === "succeeded"
        ? "ok"
        : state.status === "cancelled"
          ? "cancelled"
          : "running";
  return {
    stepId: id,
    toolName: name,
    kind: toolKind(name),
    status,
    target: safe(state.input?.filePath ?? state.input?.path ?? state.input?.pattern),
    outputFull: toolOutput(state.output ?? state.content),
    error: safe(state.error),
  };
}
function publicPart(part: RecordObject) {
  if (part?.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string") {
    return { type: "text", id: part.id, text: safe(part.text) };
  }
  if (part?.type !== "tool") return undefined;
  const step = toolPart("public", part);
  if (!step) return undefined;
  return {
    type: "tool",
    id: part.id,
    callID: part.callID,
    tool: step.toolName,
    state: {
      status: part.state.status,
      input: { path: step.target },
      output: step.outputFull,
      error: step.error,
    },
  };
}
function publicMessage(row: SourceRow) {
  const data = decode(row.data),
    selection = modelOf(data);
  return JSON.stringify({
    role: data.role,
    parentID: data.parentID,
    text: safe(data.text),
    modelID: selection.model,
    variant: selection.effort,
    finish: Boolean(data.finish || data.time?.completed),
    error: Boolean(data.error),
    content: Array.isArray(data.content) ? data.content.map(publicPart).filter(Boolean) : undefined,
  });
}
function project(entry: CatalogEntry, document: Document, provider: string) {
  const id = entry.metadata.externalSessionId;
  const transcript = new Transcript(provider, id);
  transcript.metadata = { ...entry.metadata };
  const projected = [...document.messages.rows.values()].sort(
    (a, b) => (a.seq ?? a.time_created) - (b.seq ?? b.time_created) || a.id.localeCompare(b.id),
  );
  const parts = new Map<string, PartRow[]>();
  for (const part of document.parts.rows.values()) {
    const group = parts.get(part.message_id) ?? [];
    group.push(part);
    parts.set(part.message_id, group);
  }
  let currentUser = "";
  for (const row of projected) {
    const data = decode(row.data),
      role = row.type ?? data.role,
      at = date(row.time_created);
    if (role !== "user" && role !== "assistant") continue;
    if (role === "user") currentUser = row.id;
    const key =
      role === "assistant" && typeof data.parentID === "string" ? data.parentID : currentUser || row.id;
    transcript.begin(key);
    const selection = modelOf(data);
    transcript.selection(selection.model, selection.effort);
    if (role === "user" && typeof data.text === "string")
      transcript.message("user", row.id, safe(data.text)!, at);
    const stored = parts
      .get(row.id)
      ?.sort(
        (a, b) => (a.ordinal ?? a.time_created) - (b.ordinal ?? b.time_created) || a.id.localeCompare(b.id),
      );
    const content: RecordObject[] =
      Array.isArray(data.content) && data.content.length
        ? data.content
        : (stored ?? []).map((part) => ({ ...decode(part.data), id: part.id }));
    for (const [ordinal, part] of content.entries()) {
      if (!part || typeof part !== "object") continue;
      const partId = typeof part.id === "string" ? part.id : row.id + ":" + ordinal;
      if (part.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string") {
        transcript.message(role, partId, safe(part.text)!, at);
      } else if (role === "assistant" && part.type === "tool") {
        const step = toolPart(id + ":" + (part.callID ?? part.id ?? partId), part);
        if (step) transcript.tool(step, at);
      }
    }
    if (role === "assistant")
      transcript.finish(
        data.error
          ? "failed"
          : data.finish || data.time?.completed
            ? "succeeded"
            : entry.metadata.status === "running"
              ? "running"
              : "succeeded",
        date(row.time_updated),
      );
  }
  for (const turn of transcript.turns) {
    // A stable public fingerprint avoids rewriting older turns on new appends.
    turn.revision = createHash("sha256")
      .update(
        JSON.stringify([
          turn.text,
          turn.model,
          turn.effort,
          turn.status,
          turn.startedAt,
          turn.endedAt,
          turn.toolSteps.map((step) => step.fingerprint),
        ]),
      )
      .digest("hex");
  }
  return transcript.turns;
}

function tableHas(db: DatabaseSync, table: string, names: readonly string[]) {
  const columns = new Set(
    db
      .prepare("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((row) => row.name),
  );
  return names.every((name) => columns.has(name));
}
function layouts(db: DatabaseSync): Layout[] {
  const requiredSession = ["id", "project_id", "directory", "title", "time_created", "time_updated"];
  const requiredMessage = ["id", "session_id", "data", "time_created", "time_updated"];
  const result: Layout[] = [];
  if (
    tableHas(db, "session_v2", requiredSession) &&
    tableHas(db, "session_message", [...requiredMessage, "type", "seq"])
  ) {
    result.push({
      sessions: "session_v2",
      messages: "session_message",
      ...(tableHas(db, "session_part", [
        "message_id",
        "session_id",
        "ordinal",
        "type",
        "call_id",
        "data",
        "time_created",
        "time_updated",
      ])
        ? { parts: "session_part" }
        : {}),
    });
  }
  if (tableHas(db, "session", requiredSession) && tableHas(db, "message", requiredMessage)) {
    result.push({
      sessions: "session",
      messages: "message",
      ...(tableHas(db, "part", [...requiredMessage, "message_id"]) ? { parts: "part" } : {}),
    });
  }
  if (!result.length) throw new Error("未识别 OpenCode 的会话数据库表结构。");
  return result;
}

/** Poll the native WAL through a read-only connection owned by the active pool. */
export class SqliteSessionHistory {
  private readonly listeners = new Map<string, (event: HistoryEvent) => void>();
  private readonly scopes = new Map<string, HistoryScope>();
  private readonly receipts = new Map<string, Map<string, string>>();
  private readonly catalog = new Map<string, CatalogEntry>();
  private readonly documents = new Map<string, Document>();
  private db?: DatabaseSync;
  private tables: Layout[] = [];
  private dataVersion = -1;
  private rowsRead = 0;
  constructor(
    readonly path = join(
      process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
      "opencode",
      "opencode.db",
    ),
    private readonly provider: "opencode" | "zcode" = "opencode",
  ) {}

  watch(instanceId: string, callback: (event: HistoryEvent) => void, scope?: HistoryScope) {
    this.listeners.set(instanceId, callback);
    if (scope && this.provider === "zcode") this.scopes.set(instanceId, scope);
    this.receipts.set(instanceId, new Map());
    return () => {
      this.listeners.delete(instanceId);
      this.scopes.delete(instanceId);
      this.receipts.delete(instanceId);
      if (!this.listeners.size) this.close();
    };
  }
  updateScope(instanceId: string, scope: HistoryScope) {
    if (this.scopes.has(instanceId)) this.scopes.set(instanceId, scope);
  }
  private close() {
    this.db?.close();
    this.db = undefined;
    this.dataVersion = -1;
    this.catalog.clear();
    this.documents.clear();
  }
  async dispose() {
    this.listeners.clear();
    this.scopes.clear();
    this.receipts.clear();
    this.close();
  }
  metrics() {
    return {
      rowsRead: this.rowsRead,
      cachedSessions: this.documents.size,
      connectionOpen: Number(Boolean(this.db)),
    };
  }
  private connect() {
    if (this.db || !this.listeners.size || !existsSync(this.path)) return this.db;
    const db = new DatabaseSync(this.path, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON");
      this.tables = layouts(db);
      this.db = db;
      return db;
    } catch {
      db.close();
      throw new Error("无法识别 " + this.provider + " 的原生会话数据库。");
    }
  }
  // ACP does not require a persisted message ID in session/prompt. Match
  // the exact new input against the native store before history catches up.
  findUserTurn(sessionId: string, prompt: string, startedAt: number) {
    try {
      const db = this.connect();
      if (!db) return;
      const expected = safe(prompt);
      const matches = new Set<string>();
      for (const { messages, parts } of this.tables) {
        const version2 = messages === "session_message";
        const whereUser = version2 ? "type='user'" : "json_extract(data,'$.role')='user'";
        const rows = db
          .prepare(
            "SELECT id,data FROM " +
              messages +
              " WHERE session_id=? AND time_created>=? AND " +
              whereUser +
              " ORDER BY time_created DESC LIMIT 12",
          )
          .all(sessionId, startedAt);
        for (const row of rows) {
          if (typeof row.id !== "string" || typeof row.data !== "string") continue;
          const data = decode(row.data);
          const contents =
            typeof data.text === "string"
              ? data.text
              : parts
                ? db
                    .prepare(
                      "SELECT data FROM " +
                        parts +
                        " WHERE session_id=? AND message_id=? ORDER BY " +
                        (parts === "part" ? "time_created,id" : "ordinal"),
                    )
                    .all(sessionId, row.id)
                    .map((part) => publicPart(decode(String(part.data))))
                    .filter((part) => part?.type === "text")
                    .map((part) => part!.text)
                    .join("")
                : undefined;
          if (contents !== undefined && safe(contents) === expected) matches.add(row.id);
        }
      }
      if (matches.size === 1) return matches.values().next().value;
    } catch {
      /* History will retry any transient database reads. */
    }
  }
  private refreshCatalog(db: DatabaseSync) {
    const version = Number(db.prepare("PRAGMA data_version").get()?.data_version);
    if (version === this.dataVersion) return;
    const previous = new Set(this.catalog.keys());
    this.catalog.clear();
    const projects = tableHas(db, "project", ["id", "worktree"]);
    for (const layout of this.tables) {
      const hasBusy =
        layout.sessions === "session_v2" && tableHas(db, layout.sessions, ["time_busy", "time_idle"]);
      const state = hasBusy
        ? "CASE WHEN COALESCE(s.time_busy,0)>COALESCE(s.time_idle,0) THEN 'running' ELSE 'idle' END"
        : "'idle'";
      const cwd = projects ? "COALESCE(NULLIF(s.directory,''),p.worktree,'')" : "s.directory";
      const where =
        this.provider === "zcode"
          ? " WHERE s.parent_id IS NULL AND s.time_archived IS NULL AND (s.task_type IS NULL OR s.task_type='interactive')"
          : "";
      const rows = db
        .prepare(
          "SELECT s.id,s.title,s.time_created,s.time_updated," +
            cwd +
            " AS cwd," +
            state +
            " AS status FROM " +
            layout.sessions +
            " s" +
            (projects ? " LEFT JOIN project p ON p.id=s.project_id" : "") +
            where +
            " ORDER BY s.time_updated DESC",
        )
        .all();
      for (const row of rows) {
        if (typeof row.id !== "string" || this.catalog.has(row.id)) continue;
        this.catalog.set(row.id, {
          layout,
          metadata: {
            externalSessionId: row.id,
            title: safe(row.title) || row.id,
            cwd: String(row.cwd ?? ""),
            createdAt: date(Number(row.time_created)),
            updatedAt: date(Number(row.time_updated)),
            status: String(row.status),
          },
        });
        previous.delete(row.id);
      }
    }
    for (const id of previous) {
      this.documents.delete(id);
      for (const seen of this.receipts.values()) seen.delete(id);
      for (const listener of this.listeners.values()) listener({ type: "removed", externalSessionId: id });
    }
    this.dataVersion = version;
  }
  async listSessions(instanceId: string) {
    if (!this.listeners.has(instanceId)) return [];
    const db = this.connect();
    if (!db) return [];
    this.refreshCatalog(db);
    const scope = this.scopes.get(instanceId),
      normalize = (path: string) =>
        process.platform === "win32" ? path.replaceAll("/", "\\").toLowerCase() : path;
    const entries = [...this.catalog.values()].filter(
      ({ metadata }) =>
        !scope?.workspaceCwd ||
        normalize(scope.workspaceCwd) === normalize(metadata.cwd) ||
        scope.externalSessionIds.includes(metadata.externalSessionId),
    );
    return (this.provider === "zcode" ? entries.slice(0, 64) : entries)
      .map((entry) => historySession(instanceId, entry.metadata))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  private signature(db: DatabaseSync, table: string | undefined, id: string) {
    if (!table) return { count: 0, updated: -1 };
    const row = db
      .prepare(
        "SELECT COUNT(*) AS count, COALESCE(MAX(time_updated),-1) AS updated FROM " +
          table +
          " WHERE session_id=?",
      )
      .get(id)!;
    return { count: Number(row.count), updated: Number(row.updated) };
  }
  private update<T extends SourceRow>(
    db: DatabaseSync,
    stream: Stream<T>,
    table: string,
    projection: string,
    id: string,
    signature: { count: number; updated: number },
    publicData: (row: T) => string,
  ) {
    if (stream.count === signature.count && stream.updated === signature.updated) return;
    const reset = stream.count > signature.count || stream.updated > signature.updated;
    if (reset) stream.rows.clear();
    const collect = (after: number) => {
      const rows = db
        .prepare("SELECT " + projection + " FROM " + table + " WHERE session_id=? AND time_updated>=?")
        .all(id, after) as unknown as T[];
      this.rowsRead += rows.length;
      for (const row of rows) stream.rows.set(row.id, { ...row, data: publicData(row) });
    };
    collect(reset ? -1 : stream.updated);
    if (stream.rows.size !== signature.count) {
      stream.rows.clear();
      collect(-1);
    }
    Object.assign(stream, signature);
  }
  async readNativeHistory(instanceId: string, id: string): Promise<NativeHistoryRead | undefined> {
    const seen = this.receipts.get(instanceId),
      db = this.db,
      entry = this.catalog.get(id);
    if (!seen || !db || !entry) return;
    const { messages, parts } = entry.layout;
    const messageSignature = this.signature(db, messages, id),
      partSignature = this.signature(db, parts, id);
    const signature = JSON.stringify([entry.layout, entry.metadata, messageSignature, partSignature]);
    const metadata = historySession(instanceId, entry.metadata);
    if (seen.get(id) === signature)
      return {
        metadata,
        turns: [],
        complete: false,
        unchanged: true,
        async acknowledge() {},
        invalidate: () => seen.delete(id),
      };
    const document = this.documents.get(id) ?? {
      messages: empty<SourceRow>(),
      parts: empty<PartRow>(),
      turns: [],
    };
    if (document.signature !== signature) {
      const base = "id,data,time_created,time_updated";
      const sequence = this.provider === "zcode" && tableHas(db, messages, ["sequence"]);
      this.update(
        db,
        document.messages,
        messages,
        base + (messages === "session_message" ? ",type,seq" : sequence ? ",sequence AS seq" : ""),
        id,
        messageSignature,
        publicMessage,
      );
      if (parts)
        this.update(
          db,
          document.parts,
          parts,
          parts === "part"
            ? base +
                ",message_id" +
                (this.provider === "zcode" && tableHas(db, "part", ["sequence"])
                  ? ",sequence AS ordinal"
                  : "")
            : "message_id||':'||ordinal AS id,message_id,ordinal,type,call_id,data,time_created,time_updated",
          id,
          partSignature,
          (row) => {
            const data = decode(row.data);
            return JSON.stringify(
              publicPart({ ...data, type: row.type ?? data.type, callID: row.call_id ?? data.callID }) ?? {},
            );
          },
        );
      document.turns = project(entry, document, this.provider);
      document.signature = signature;
    }
    this.documents.delete(id);
    this.documents.set(id, document);
    if (this.documents.size > 16) this.documents.delete(this.documents.keys().next().value!);
    return {
      metadata,
      turns: document.turns,
      complete: true,
      unchanged: false,
      acknowledge: async () => {
        if (this.receipts.get(instanceId) === seen) seen.set(id, signature);
      },
      invalidate: () => {
        seen.delete(id);
        this.documents.delete(id);
      },
    };
  }
  async readSessionTurns(instanceId: string, id: string) {
    return (await this.readNativeHistory(instanceId, id))?.turns ?? [];
  }
}
