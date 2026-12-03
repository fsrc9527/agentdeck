import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { redact, redactText } from "./redact.js";
import { schema } from "./schema.js";
import { textChunk } from "./text.js";
import type { HistoryToolStep, HistoryTurn } from "@agentdeck/adapters";
import {
  type DispatchTask,
  type HubRole,
  type NormalizedToolStep,
  type NormalizedTurn,
  type SessionMeta,
  HubError,
} from "@agentdeck/protocol";
import { stepFingerprint } from "@agentdeck/protocol/node";

export const now = () => new Date().toISOString();
export const historyId = (scope: string, key: string) =>
  "history:" +
  createHash("sha256")
    .update(scope + "\0" + key)
    .digest("hex");

export interface InstanceRow {
  instance_id: string;
  agent_type: string;
  display_name: string;
  is_open: number;
  hub_role: HubRole;
  workspace_cwd: string;
  history_cwd: string | null;
  active_session_id: string | null;
  default_model: string | null;
  default_effort: string | null;
  auth_token_hash: string;
  config_json: string;
  sort_order: number;
  updated_at: string;
}

type Row = Record<string, any>;

export class Store {
  readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    const version = this.get("PRAGMA user_version")!.user_version;
    if (version > 8) {
      this.db.close();
      throw new Error("This database requires a newer AgentDeck version.");
    }
    this.db.exec(schema);
    if (version < 8)
      this.transaction(() => {
        const columns = new Set(this.all("PRAGMA table_info(agent_instances)").map((row) => row.name));
        if (columns.has("hosting_mode")) this.db.exec("ALTER TABLE agent_instances DROP COLUMN hosting_mode");
        if (!columns.has("history_cwd")) {
          this.db.exec("ALTER TABLE agent_instances ADD COLUMN history_cwd TEXT");
          if (version > 0) this.db.exec("UPDATE agent_instances SET history_cwd=workspace_cwd");
        }
      });
    const turnColumns = new Set(this.all("PRAGMA table_info(turns)").map((row) => row.name));
    for (const name of ["task_id", "external_turn_id"])
      if (!turnColumns.has(name)) this.db.exec(`ALTER TABLE turns ADD COLUMN ${name} TEXT`);
    for (const name of ["projection_revision", "content_revision", "tools_revision"])
      if (!turnColumns.has(name))
        this.db.exec(`ALTER TABLE turns ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
    if (!this.all("PRAGMA table_info(tool_steps)").some((row) => row.name === "content_hash"))
      this.db.exec("ALTER TABLE tool_steps ADD COLUMN content_hash TEXT");
    const taskColumns = new Set(this.all("PRAGMA table_info(dispatch_tasks)").map((row) => row.name));
    for (const [name, definition] of [
      ["source_cwd", "TEXT"],
      ["isolation", "TEXT NOT NULL DEFAULT 'shared'"],
      ["worktree_id", "TEXT"],
    ]) {
      if (!taskColumns.has(name)) this.db.exec(`ALTER TABLE dispatch_tasks ADD COLUMN ${name} ${definition}`);
    }
    this.run("UPDATE dispatch_tasks SET source_cwd=cwd WHERE source_cwd IS NULL");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS turns_native_identity ON turns(session_id,external_turn_id,role)",
    );
    if (version < 3)
      this.db.exec(
        "INSERT OR IGNORE INTO context_fts_keys(fts_id,entity_type,entity_id,instance_id,session_id) SELECT rowid,entity_type,entity_id,instance_id,session_id FROM context_fts",
      );
    this.db.exec("PRAGMA user_version=8");
  }
  close() {
    this.statements.clear();
    this.db.close();
  }
  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
      if (this.statements.size > 256) this.statements.delete(this.statements.keys().next().value!);
    }
    return statement;
  }
  all<T = Row>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.statement(sql).all(...values) as unknown as T[];
  }
  get<T = Row>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }
  run(sql: string, ...values: SQLInputValue[]) {
    return this.statement(sql).run(...values);
  }
  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recover() {
    this.transaction(() => {
      const timestamp = now();
      this.run(
        "UPDATE dispatch_tasks SET status='disconnected', error='The Hub exited before this task completed.', finished_at=? WHERE status IN ('queued','waiting_approval','running')",
        timestamp,
      );
      this.run("UPDATE turns SET status='disconnected', ended_at=? WHERE status='running'", timestamp);
      this.run("UPDATE sessions SET status='idle' WHERE status='running'");
      this.run("UPDATE agent_instances SET is_open=0, hub_role='off'");
    });
  }

  instances(openOnly = true) {
    return this.all<InstanceRow>(
      `SELECT * FROM agent_instances ${openOnly ? "WHERE is_open=1" : ""} ORDER BY sort_order, updated_at`,
    );
  }
  instance(id: string) {
    return this.get<InstanceRow>("SELECT * FROM agent_instances WHERE instance_id=?", id);
  }

  sessions(instanceId: string, openOnly = false) {
    return this.all(
      `SELECT * FROM sessions WHERE instance_id=? ${openOnly ? "AND is_tab_open=1" : ""} ORDER BY updated_at DESC`,
      instanceId,
    ).map(mapSession);
  }
  session(id: string) {
    const row = this.get("SELECT * FROM sessions WHERE session_id=?", id);
    return row ? mapSession(row) : undefined;
  }
  createSession(
    instanceId: string,
    title: string,
    cwd: string,
    origin: SessionMeta["origin"],
    parentTaskId: string | null,
    edit: boolean,
  ) {
    const id = randomUUID();
    const timestamp = now();
    this.run(
      "INSERT INTO sessions(session_id,instance_id,title,cwd,origin,parent_task_id,edit_enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
      id,
      instanceId,
      redactText(title),
      cwd,
      origin,
      parentTaskId,
      Number(edit),
      timestamp,
      timestamp,
    );
    return this.session(id)!;
  }

  addTurn(
    sessionId: string,
    role: NormalizedTurn["role"],
    text: string,
    source: NormalizedTurn["source"],
    dispatchedBy?: string,
    taskId?: string,
  ) {
    const session = this.session(sessionId)!;
    const index =
      (this.get("SELECT MAX(turn_index) AS last FROM turns WHERE session_id=?", sessionId)?.last ?? 0) + 1;
    const id = randomUUID();
    this.run(
      "INSERT INTO turns(turn_id,session_id,instance_id,turn_index,role,source,dispatched_by,task_id,status,summary,content_md,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      id,
      sessionId,
      session.instanceId,
      index,
      role,
      source,
      dispatchedBy ?? null,
      taskId ?? null,
      role === "assistant" ? "running" : "succeeded",
      redactText(text).slice(0, 200),
      redactText(text),
      now(),
    );
    this.index("turn", id, session.instanceId, sessionId, `${session.title} ${role}`, text);
    return id;
  }

  updateTurn(id: string, text: string, status = "running", files: string[] = []) {
    const clean = redactText(text);
    this.run(
      "UPDATE turns SET content_revision=content_revision+(content_md<>?),projection_revision=projection_revision+1,content_md=?, summary=?, status=?, touched_files_json=?, ended_at=? WHERE turn_id=?",
      clean,
      clean,
      clean.slice(0, 200),
      status,
      JSON.stringify(redact(files)),
      status === "running" ? null : now(),
      id,
    );
    const row = this.get("SELECT session_id, instance_id FROM turns WHERE turn_id=?", id)!;
    this.index("turn", id, row.instance_id, row.session_id, "assistant", clean);
  }

  putStep(turnId: string, step: NormalizedToolStep, fingerprint?: string) {
    const clean = redact(step);
    const hash = fingerprint ?? stepFingerprint(clean);
    if (this.get("SELECT content_hash FROM tool_steps WHERE step_id=?", clean.stepId)?.content_hash === hash)
      return;
    const order = this.get(
      "SELECT COALESCE(MAX(step_order),0)+1 AS next FROM tool_steps WHERE turn_id=?",
      turnId,
    )!.next;
    this.run(
      `INSERT INTO tool_steps(step_id,turn_id,step_order,tool_name,kind,target,status,output_preview,output_full,error,content_hash,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(step_id) DO UPDATE SET tool_name=excluded.tool_name,kind=excluded.kind,status=excluded.status,target=COALESCE(excluded.target,tool_steps.target),
      output_preview=COALESCE(excluded.output_preview,tool_steps.output_preview),output_full=COALESCE(excluded.output_full,tool_steps.output_full),error=excluded.error,content_hash=excluded.content_hash,updated_at=excluded.updated_at`,
      clean.stepId,
      turnId,
      order,
      clean.toolName,
      clean.kind,
      clean.target?.slice(0, 240) ?? null,
      clean.status,
      (clean.outputPreview ?? clean.outputFull)?.slice(0, 500) ?? null,
      clean.outputFull ?? null,
      clean.error ?? null,
      hash,
      now(),
    );
    this.run(
      "UPDATE turns SET projection_revision=projection_revision+1,tools_revision=tools_revision+1 WHERE turn_id=?",
      turnId,
    );
    const turn = this.get("SELECT instance_id,session_id FROM turns WHERE turn_id=?", turnId)!;
    this.index(
      "step",
      clean.stepId,
      turn.instance_id,
      turn.session_id,
      clean.toolName,
      `${clean.target ?? ""}\n${clean.outputFull ?? clean.outputPreview ?? ""}`,
    );
  }

  private putHistoryStep(turnId: string, step: HistoryToolStep) {
    const id = historyId(turnId, step.stepId);
    if (
      this.get("SELECT content_hash FROM tool_steps WHERE step_id=?", id)?.content_hash === step.fingerprint
    )
      return;
    if (!step.outputRef || step.outputFull !== undefined) {
      this.putStep(turnId, { ...step, stepId: id }, step.fingerprint);
      return;
    }
    const ref = step.outputRef;
    if (
      this.get("SELECT content_hash FROM tool_steps WHERE step_id=?", ref.stepId)?.content_hash !==
      ref.fingerprint
    )
      throw new HubError(
        "HISTORY_CACHE_STALE",
        "A referenced native tool output changed; rebuild the source checkpoint.",
      );
    const clean = redact(step),
      turn = this.get("SELECT instance_id,session_id FROM turns WHERE turn_id=?", turnId)!;
    const order = this.get(
      "SELECT COALESCE(MAX(step_order),0)+1 AS next FROM tool_steps WHERE turn_id=?",
      turnId,
    )!.next;
    this.run(
      `INSERT INTO tool_steps(step_id,turn_id,step_order,tool_name,kind,target,status,output_preview,output_full,error,content_hash,updated_at)
      SELECT ?,?,?,?,?,?,?,output_preview,output_full,error,?,? FROM tool_steps WHERE step_id=?
      ON CONFLICT(step_id) DO UPDATE SET tool_name=excluded.tool_name,kind=excluded.kind,target=excluded.target,status=excluded.status,
      output_preview=excluded.output_preview,output_full=excluded.output_full,error=excluded.error,content_hash=excluded.content_hash,updated_at=excluded.updated_at`,
      id,
      turnId,
      order,
      clean.toolName,
      clean.kind,
      clean.target?.slice(0, 240) ?? null,
      clean.status,
      step.fingerprint,
      now(),
      ref.stepId,
    );
    this.run(
      "UPDATE turns SET projection_revision=projection_revision+1,tools_revision=tools_revision+1 WHERE turn_id=?",
      turnId,
    );
    this.run(
      "INSERT OR IGNORE INTO context_fts_keys(entity_type,entity_id,instance_id,session_id) VALUES('step',?,?,?)",
      id,
      turn.instance_id,
      turn.session_id,
    );
    const key = this.get("SELECT fts_id FROM context_fts_keys WHERE entity_type='step' AND entity_id=?", id)!;
    this.run("DELETE FROM context_fts WHERE rowid=?", key.fts_id);
    this.run(
      `INSERT INTO context_fts(rowid,entity_type,entity_id,instance_id,session_id,title,body)
      SELECT ?,'step',?,?,?,?,? || char(10) || COALESCE(output_full,output_preview,'') FROM tool_steps WHERE step_id=?`,
      key.fts_id,
      id,
      turn.instance_id,
      turn.session_id,
      clean.toolName,
      clean.target ?? "",
      ref.stepId,
    );
  }

  async importHistory(
    instanceId: string,
    metadata: SessionMeta,
    turns: HistoryTurn[],
    reorder = true,
    signal?: AbortSignal,
  ) {
    if (!metadata.externalSessionId) throw new Error("Native history has no external session ID.");
    signal?.throwIfAborted();
    const jobs: Array<{ id: string; steps: HistoryTurn["toolSteps"] }> = [];
    const sessionId = this.transaction(() => {
      const row = this.get(
        "SELECT * FROM sessions WHERE instance_id=? AND external_session_id=?",
        instanceId,
        metadata.externalSessionId,
      );
      const session = row
        ? mapSession(row)
        : this.createSession(instanceId, metadata.title, metadata.cwd, "external_sync", null, false);
      const syncing = turns.some((turn) => {
        const existing = this.get(
          "SELECT source FROM turns WHERE session_id=? AND external_turn_id=? AND role=?",
          session.sessionId,
          turn.externalTurnId,
          turn.role,
        );
        return !existing || existing.source === "external_sync";
      });
      if (!row) this.run("UPDATE sessions SET is_tab_open=0 WHERE session_id=?", session.sessionId);
      const title =
        metadata.title === metadata.externalSessionId && session.origin !== "external_sync"
          ? session.title
          : metadata.title;
      this.run(
        "UPDATE sessions SET external_session_id=?,title=?,cwd=?,current_model=COALESCE(?,current_model),current_effort=COALESCE(?,current_effort),status=?,updated_at=? WHERE session_id=?",
        metadata.externalSessionId,
        redactText(title),
        metadata.cwd,
        metadata.currentModel,
        metadata.currentEffort,
        syncing ? "syncing" : metadata.status,
        metadata.updatedAt,
        session.sessionId,
      );
      let temporaryIndex = this.get(
        "SELECT COALESCE(MAX(turn_index),0) AS last FROM turns WHERE session_id=?",
        session.sessionId,
      )!.last;
      for (const incoming of turns) {
        const existing = this.get(
          "SELECT * FROM turns WHERE session_id=? AND external_turn_id=? AND role=?",
          session.sessionId,
          incoming.externalTurnId,
          incoming.role,
        );
        const id =
          existing?.turn_id ?? historyId(session.sessionId, `${incoming.externalTurnId}:${incoming.role}`);
        const text = redactText(incoming.text);
        const source = existing?.source ?? "external_sync";
        const startedAt =
          existing?.source && existing.source !== "external_sync" ? existing.started_at : incoming.startedAt;
        const status =
          existing?.status === "cancelled" && source !== "external_sync" ? "cancelled" : incoming.status;
        this.run(
          `INSERT INTO turns(turn_id,session_id,instance_id,turn_index,role,source,external_turn_id,model,effort,status,summary,content_md,touched_files_json,started_at,ended_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(turn_id) DO UPDATE SET model=COALESCE(excluded.model,turns.model),effort=COALESCE(excluded.effort,turns.effort),
          content_revision=turns.content_revision+(turns.content_md<>excluded.content_md),projection_revision=turns.projection_revision+1,
          status=excluded.status,summary=excluded.summary,content_md=excluded.content_md,touched_files_json=excluded.touched_files_json,started_at=excluded.started_at,ended_at=excluded.ended_at`,
          id,
          session.sessionId,
          instanceId,
          existing?.turn_index ?? ++temporaryIndex,
          incoming.role,
          source,
          incoming.externalTurnId,
          incoming.model ?? null,
          incoming.effort ?? null,
          status,
          text.slice(0, 200),
          text,
          JSON.stringify(redact(incoming.touchedFiles)),
          startedAt,
          incoming.endedAt ?? null,
        );
        if (!existing || existing.content_md !== text || session.title !== title)
          this.index("turn", id, instanceId, session.sessionId, `${title} ${incoming.role}`, text);
        // Hub-produced tool IDs remain stable for existing raw_step links.
        if (source === "external_sync") {
          jobs.push({ id, steps: incoming.toolSteps });
        }
      }
      return session.sessionId;
    });
    for (const job of jobs) {
      const wanted = new Set(job.steps.map((step) => historyId(job.id, step.stepId)));
      const stale = this.all("SELECT step_id FROM tool_steps WHERE turn_id=?", job.id).filter(
        (row) => !wanted.has(row.step_id),
      );
      if (stale.length)
        this.run(
          "UPDATE turns SET projection_revision=projection_revision+1,tools_revision=tools_revision+1 WHERE turn_id=?",
          job.id,
        );
      for (let offset = 0; offset < stale.length; offset += 20) {
        signal?.throwIfAborted();
        this.transaction(() => {
          for (const old of stale.slice(offset, offset + 20)) {
            this.unindex("step", old.step_id);
            this.run("DELETE FROM tool_steps WHERE step_id=?", old.step_id);
          }
        });
        await yieldLoop();
      }
      for (let offset = 0; offset < job.steps.length; offset += 20) {
        signal?.throwIfAborted();
        this.transaction(() => {
          for (const step of job.steps.slice(offset, offset + 20)) this.putHistoryStep(job.id, step);
        });
        await yieldLoop();
      }
    }
    signal?.throwIfAborted();
    this.transaction(() => {
      if (turns.length && reorder) this.reorderTurns(sessionId);
      const last = this.get(
        "SELECT content_md FROM turns WHERE session_id=? AND role='assistant' ORDER BY turn_index DESC LIMIT 1",
        sessionId,
      );
      if (last)
        this.run(
          "UPDATE sessions SET summary=? WHERE session_id=?",
          last.content_md.slice(0, 200),
          sessionId,
        );
      if (reorder) this.run("UPDATE sessions SET status=? WHERE session_id=?", metadata.status, sessionId);
    });
    return this.session(sessionId)!;
  }

  private reorderTurns(sessionId: string) {
    const groups = new Map<string, { time: string; rows: Row[] }>();
    for (const row of this.all(
      "SELECT turn_id,turn_index,external_turn_id,task_id,role,started_at FROM turns WHERE session_id=? ORDER BY turn_index",
      sessionId,
    )) {
      const key = row.external_turn_id ?? row.task_id ?? row.turn_id;
      let group = groups.get(key);
      if (!group) {
        group = { time: row.started_at, rows: [] };
        groups.set(key, group);
      }
      group.time = group.time < row.started_at ? group.time : row.started_at;
      group.rows.push(row);
    }
    const ordered = [...groups.values()]
      .sort((a, b) => a.time.localeCompare(b.time))
      .flatMap((group) =>
        group.rows.sort(
          (a, b) => (a.role === "user" ? 0 : 1) - (b.role === "user" ? 0 : 1) || a.turn_index - b.turn_index,
        ),
      );
    this.run("UPDATE turns SET turn_index=-turn_index WHERE session_id=?", sessionId);
    ordered.forEach((row, index) =>
      this.run("UPDATE turns SET turn_index=? WHERE turn_id=?", index + 1, row.turn_id),
    );
  }

  reconcileHistory(sessionId: string, turns: HistoryTurn[]) {
    const wanted = new Set(turns.map((turn) => `${turn.externalTurnId}:${turn.role}`));
    const stale = this.all(
      "SELECT turn_id,external_turn_id,role FROM turns WHERE session_id=? AND source='external_sync'",
      sessionId,
    ).filter((turn) => !wanted.has(`${turn.external_turn_id}:${turn.role}`));
    if (!stale.length) return;
    this.transaction(() => {
      for (const turn of stale) {
        this.unindex("turn", turn.turn_id);
        for (const step of this.all("SELECT step_id FROM tool_steps WHERE turn_id=?", turn.turn_id))
          this.unindex("step", step.step_id);
        this.run("DELETE FROM turns WHERE turn_id=?", turn.turn_id);
      }
      this.reorderTurns(sessionId);
      const last = this.get(
        "SELECT content_md FROM turns WHERE session_id=? AND role='assistant' ORDER BY turn_index DESC LIMIT 1",
        sessionId,
      );
      this.run(
        "UPDATE sessions SET summary=? WHERE session_id=?",
        last?.content_md.slice(0, 200) ?? "",
        sessionId,
      );
    });
  }

  removeExternalHistory(sessionId: string) {
    const session = this.session(sessionId);
    if (!session) return;
    const own = this.get("SELECT task_id FROM dispatch_tasks WHERE target_session_id=? LIMIT 1", sessionId);
    this.transaction(() => {
      if (!own && session.origin === "external_sync") {
        for (const key of this.all(
          "SELECT entity_type,entity_id FROM context_fts_keys WHERE session_id=?",
          sessionId,
        ))
          this.unindex(key.entity_type, key.entity_id);
        this.run("DELETE FROM sessions WHERE session_id=?", sessionId);
      } else this.run("UPDATE sessions SET is_tab_open=0,status='unavailable' WHERE session_id=?", sessionId);
      if (this.instance(session.instanceId)?.active_session_id === sessionId) {
        const next = this.sessions(session.instanceId, true).find(
          (candidate) => candidate.sessionId !== sessionId,
        );
        this.run(
          "UPDATE agent_instances SET active_session_id=? WHERE instance_id=?",
          next?.sessionId ?? null,
          session.instanceId,
        );
      }
    });
  }

  step(id: string, full = true) {
    const columns = full
      ? "tool_steps.*"
      : "step_id,tool_name,kind,target,tool_steps.status,output_preview,content_hash,substr(tool_steps.error,1,200) AS error";
    const row = this.get(
      `SELECT ${columns},turns.session_id,turns.instance_id FROM tool_steps JOIN turns USING(turn_id) WHERE step_id=?`,
      id,
    );
    return row
      ? { ...mapStep(row), sessionId: row.session_id as string, instanceId: row.instance_id as string }
      : undefined;
  }

  stepPage(
    id: string,
    offset: number,
    limit: number,
    instanceId: string,
    sessionId?: string,
    field: "output" | "error" = "output",
  ) {
    const expression =
      field === "error" ? "COALESCE(tool_steps.error,'')" : "COALESCE(output_full,output_preview,'')";
    const row = this.get(
      `SELECT step_id,tool_name,kind,target,tool_steps.status,output_preview,content_hash,substr(tool_steps.error,1,200) AS error,turns.session_id,turns.instance_id,
      substr(CAST(${expression} AS BLOB),?,?) AS output_chunk,length(CAST(${expression} AS BLOB)) AS output_bytes
      FROM tool_steps JOIN turns USING(turn_id) WHERE step_id=? AND turns.instance_id=? AND (? IS NULL OR turns.session_id=?)`,
      offset + 1,
      limit * 4 + 3,
      id,
      instanceId,
      sessionId ?? null,
      sessionId ?? null,
    );
    return row
      ? {
          step: mapStep(row),
          sessionId: row.session_id as string,
          instanceId: row.instance_id as string,
          text: textChunk(row.output_chunk, limit),
          total: row.output_bytes as number,
        }
      : undefined;
  }

  snapshotPage(
    sessionId: string,
    options: {
      overview: boolean;
      before?: number;
      turnId?: string;
      textOffset: number;
      textLimit: number;
      stepOffset: number;
      stepLimit: number;
      limit: number;
    },
  ) {
    const column = options.overview ? "summary" : "content_md";
    const filter = options.turnId ? "turn_id=?" : "turn_index<?";
    const rows = this.all(
      `SELECT * FROM (SELECT turn_id,session_id,turn_index,role,source,dispatched_by,model,effort,status,summary,
      substr(CAST(${column} AS BLOB),?,?) AS text_chunk,length(CAST(${column} AS BLOB)) AS text_bytes,touched_files_json,started_at,ended_at,projection_revision,content_revision,tools_revision
      FROM turns WHERE session_id=? AND ${filter} ORDER BY turn_index DESC LIMIT ?) ORDER BY turn_index`,
      options.textOffset + 1,
      options.textLimit * 4 + 3,
      sessionId,
      options.turnId ?? options.before ?? Number.MAX_SAFE_INTEGER,
      options.turnId ? 1 : options.limit,
    );
    return rows.map((row) => {
      const count = this.get("SELECT COUNT(*) AS total FROM tool_steps WHERE turn_id=?", row.turn_id)!
        .total as number;
      const steps = options.overview
        ? []
        : this.all(
            `SELECT step_id,tool_name,kind,target,status,output_preview,content_hash,substr(error,1,200) AS error
        FROM tool_steps WHERE turn_id=? ORDER BY step_order LIMIT ? OFFSET ?`,
            row.turn_id,
            options.stepLimit,
            options.stepOffset,
          ).map(mapStep);
      return {
        turnId: row.turn_id as string,
        sessionId,
        index: row.turn_index as number,
        role: row.role,
        source: row.source,
        dispatchedBy: row.dispatched_by ?? undefined,
        model: row.model,
        effort: row.effort,
        status: row.status,
        summary: row.summary,
        text: textChunk(row.text_chunk, options.textLimit),
        text_total_bytes: row.text_bytes as number,
        toolSteps: steps,
        tool_step_count: count,
        revision: row.projection_revision as number,
        text_revision: row.content_revision as number,
        tools_revision: row.tools_revision as number,
        touchedFiles: JSON.parse(row.touched_files_json),
        startedAt: row.started_at,
        endedAt: row.ended_at ?? undefined,
      } as NormalizedTurn & {
        text_total_bytes: number;
        tool_step_count: number;
        revision: number;
        text_revision: number;
        tools_revision: number;
      };
    });
  }

  turns(sessionId: string, before = Number.MAX_SAFE_INTEGER, limit = 6) {
    return this.all(
      "SELECT * FROM (SELECT * FROM turns WHERE session_id=? AND turn_index<? ORDER BY turn_index DESC LIMIT ?) ORDER BY turn_index",
      sessionId,
      before,
      limit,
    ).map(
      (row) =>
        ({
          turnId: row.turn_id,
          sessionId,
          index: row.turn_index,
          role: row.role,
          source: row.source,
          dispatchedBy: row.dispatched_by ?? undefined,
          model: row.model,
          effort: row.effort,
          status: row.status,
          summary: row.summary,
          text: row.content_md,
          toolSteps: this.all(
            "SELECT * FROM tool_steps WHERE turn_id=? ORDER BY step_order",
            row.turn_id,
          ).map(mapStep),
          touchedFiles: JSON.parse(row.touched_files_json),
          startedAt: row.started_at,
          endedAt: row.ended_at ?? undefined,
        }) as NormalizedTurn,
    );
  }

  insertTask(task: DispatchTask) {
    this.run(
      `INSERT INTO dispatch_tasks(task_id,caller_instance_id,target_instance_id,target_session_id,call_chain_json,depth,prompt,cwd,requested_model,resolved_model,requested_effort,resolved_effort,edit_requested,approval_status,execution_profile,native_overrides_json,status,timeout_seconds,created_at,source_cwd,isolation,worktree_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      task.task_id,
      task.caller_instance_id,
      task.target_instance_id,
      task.target_session_id,
      JSON.stringify(task.call_chain),
      task.depth,
      redactText(task.prompt),
      task.cwd,
      task.requested_model,
      task.resolved_model,
      task.requested_effort,
      task.resolved_effort,
      Number(task.edit_requested),
      task.approval_status,
      task.execution_profile,
      JSON.stringify(redact(task.native_overrides)),
      task.status,
      task.timeout_seconds,
      task.created_at,
      task.source_cwd,
      task.isolation,
      task.worktree_id,
    );
  }
  task(id: string) {
    const row = this.get("SELECT * FROM dispatch_tasks WHERE task_id=?", id);
    return row ? mapTask(row) : undefined;
  }
  tasks() {
    return this.all("SELECT * FROM dispatch_tasks ORDER BY created_at DESC LIMIT 300").map(mapTask);
  }

  taskPreviews(instanceIds: string[], limit = 60) {
    if (!instanceIds.length) return [];
    return this.all(
      `SELECT task_id,caller_instance_id,target_instance_id,target_session_id,call_chain_json,depth,substr(prompt,1,1600) AS prompt,cwd,source_cwd,isolation,worktree_id,
      requested_model,resolved_model,requested_effort,resolved_effort,edit_requested,approval_status,execution_profile,native_overrides_json,status,
      substr(answer,1,2000) AS answer,error,touched_files_json,created_at,started_at,finished_at,timeout_seconds
      FROM dispatch_tasks WHERE target_instance_id IN (${instanceIds.map(() => "?").join(",")})
      ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'waiting_approval' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END,created_at DESC,rowid DESC LIMIT ?`,
      ...instanceIds,
      limit,
    ).map(mapTask);
  }

  pendingTaskIds(scope?: { instanceId: string } | { sessionId: string }) {
    let filter = "",
      values: string[] = [];
    if (scope && "instanceId" in scope) {
      filter = " AND (target_instance_id=? OR caller_instance_id=?)";
      values = [scope.instanceId, scope.instanceId];
    } else if (scope) {
      filter = " AND target_session_id=?";
      values = [scope.sessionId];
    }
    return this.all<{ task_id: string }>(
      "SELECT task_id FROM dispatch_tasks WHERE status IN ('queued','waiting_approval','running')" + filter,
      ...values,
    ).map((row) => row.task_id);
  }

  updateTask(id: string, values: Partial<DispatchTask>) {
    const allowed = new Set([
      "status",
      "answer",
      "error",
      "approval_status",
      "resolved_model",
      "resolved_effort",
      "started_at",
      "finished_at",
      "cwd",
    ]);
    const entries = Object.entries(values).filter(([key]) => allowed.has(key));
    if (!entries.length) return;
    this.run(
      `UPDATE dispatch_tasks SET ${entries.map(([key]) => `${key}=?`).join(",")} WHERE task_id=?`,
      ...entries.map(([key, value]) =>
        typeof value === "string" && key !== "cwd" ? redactText(value) : (value as SQLInputValue),
      ),
      id,
    );
  }

  index(type: string, id: string, instanceId: string, sessionId: string | null, title: string, body: string) {
    let key = this.get("SELECT fts_id FROM context_fts_keys WHERE entity_type=? AND entity_id=?", type, id);
    if (!key) {
      const inserted = this.run(
        "INSERT INTO context_fts_keys(entity_type,entity_id,instance_id,session_id) VALUES(?,?,?,?)",
        type,
        id,
        instanceId,
        sessionId,
      );
      key = { fts_id: inserted.lastInsertRowid };
    }
    this.run("DELETE FROM context_fts WHERE rowid=?", key.fts_id);
    this.run(
      "INSERT INTO context_fts(rowid,entity_type,entity_id,instance_id,session_id,title,body) VALUES(?,?,?,?,?,?,?)",
      key.fts_id,
      type,
      id,
      instanceId,
      sessionId,
      redactText(title),
      redactText(body),
    );
  }
  private unindex(type: string, id: string) {
    const key = this.get("SELECT fts_id FROM context_fts_keys WHERE entity_type=? AND entity_id=?", type, id);
    if (key) {
      this.run("DELETE FROM context_fts WHERE rowid=?", key.fts_id);
      this.run("DELETE FROM context_fts_keys WHERE fts_id=?", key.fts_id);
    }
  }

  search(query: string, instanceIds: string[], limit: number) {
    if (!instanceIds.length) return [];
    const words = query.split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const phrase = words.map((word) => '"' + word.replaceAll('"', '""') + '"').join(" AND ");
    // FTS5 snippet() can spend seconds scoring dense repeated matches in large
    // tool logs. Keep ranking in FTS and extract a bounded first-match context.
    const rows = this.all(
      `SELECT entity_type,entity_id,instance_id,session_id,title,
      substr(body,max(1,instr(lower(body),lower(?))-80),320) AS snippet
      FROM context_fts WHERE context_fts MATCH ? AND instance_id IN (${instanceIds.map(() => "?").join(",")}) ORDER BY rank LIMIT ?`,
      words[0]!,
      phrase,
      ...instanceIds,
      limit,
    );
    const pattern = new RegExp(
      words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
      "giu",
    );
    return rows.map((row) => ({ ...row, snippet: (row.snippet as string).replace(pattern, "[$&]") }));
  }

  postBoard(
    author: string,
    input: { channel: string; key: string; title: string; content: string; tags: string[] },
  ) {
    const clean = redact(input);
    const id =
      this.get("SELECT id FROM blackboard_entries WHERE channel=? AND entry_key=?", clean.channel, clean.key)
        ?.id ?? randomUUID();
    this.run(
      `INSERT INTO blackboard_entries(id,channel,entry_key,author_instance_id,title,content_md,tags_json,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(channel,entry_key) DO UPDATE SET author_instance_id=excluded.author_instance_id,title=excluded.title,content_md=excluded.content_md,tags_json=excluded.tags_json,updated_at=excluded.updated_at`,
      id,
      clean.channel,
      clean.key,
      author,
      clean.title,
      clean.content,
      JSON.stringify(clean.tags),
      now(),
    );
    this.index("board", id, author, null, clean.title, clean.content);
    return { id, ...clean, author_instance_id: author };
  }

  board(instanceIds: string[], channel?: string, key?: string, limit = 20) {
    const authors = ["human", ...new Set(instanceIds.filter((id) => id !== "human"))];
    const conditions = ["author_instance_id IN (" + authors.map(() => "?").join(",") + ")"];
    const values: SQLInputValue[] = [...authors];
    if (channel) {
      conditions.push("channel=?");
      values.push(channel);
    }
    if (key) {
      conditions.push("entry_key=?");
      values.push(key);
    }
    values.push(limit);
    return this.all(
      `SELECT id,channel,entry_key AS key,author_instance_id,title,content_md AS content,tags_json,updated_at FROM blackboard_entries WHERE ${conditions.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
      ...values,
    ).map(
      (
        row,
      ): {
        id: string;
        channel: string;
        key: string;
        author_instance_id: string;
        title: string;
        content: string;
        tags: string[];
        updated_at: string;
      } => ({
        id: row.id,
        channel: row.channel,
        key: row.key,
        author_instance_id: row.author_instance_id,
        title: row.title,
        content: row.content,
        tags: JSON.parse(row.tags_json),
        updated_at: row.updated_at,
      }),
    );
  }

  audit(actor: string, action: string, target?: string, detail: unknown = {}) {
    this.run(
      "INSERT INTO audit_logs(timestamp,actor_instance_id,action,target_instance_id,detail_json) VALUES(?,?,?,?,?)",
      now(),
      actor,
      action,
      target ?? null,
      JSON.stringify(redact(detail)),
    );
  }
}

function mapSession(row: Row): SessionMeta {
  return {
    sessionId: row.session_id,
    instanceId: row.instance_id,
    externalSessionId: row.external_session_id,
    title: row.title,
    cwd: row.cwd,
    origin: row.origin,
    parentTaskId: row.parent_task_id,
    isTabOpen: Boolean(row.is_tab_open),
    currentModel: row.current_model,
    currentEffort: row.current_effort,
    editEnabled: Boolean(row.edit_enabled),
    status: row.status,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapStep(row: Row): NormalizedToolStep {
  return {
    stepId: row.step_id,
    toolName: row.tool_name,
    kind: row.kind,
    target: row.target ?? undefined,
    status: row.status,
    outputPreview: row.output_preview ?? undefined,
    outputFull: row.output_full ?? undefined,
    error: row.error ?? undefined,
    revision: row.content_hash ?? undefined,
  };
}
function mapTask(row: Row): DispatchTask {
  const { call_chain_json, native_overrides_json, touched_files_json, ...rest } = row;
  return {
    ...rest,
    call_chain: JSON.parse(call_chain_json),
    native_overrides: JSON.parse(native_overrides_json),
    touched_files: JSON.parse(touched_files_json),
    edit_requested: Boolean(row.edit_requested),
  } as DispatchTask;
}
