import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import type { NativeHistoryCache, HistoryToolStep, HistoryOutputRef } from "@agentdeck/adapters";
import type { NativeSession } from "@agentdeck/adapters/history";
import { historyId, Store, now } from "../db/store.js";
import { redact } from "../db/redact.js";

const compress = promisify(gzip),
  decompress = promisify(gunzip);

/** Parser bodies are lazy and compressed. Large public outputs stay in tool_steps. */
export class SqliteHistoryCache implements NativeHistoryCache {
  private ticket = 0;
  private readonly committed = new Map<string, number>();
  constructor(private readonly store: Store) {}
  reserve() {
    return ++this.ticket;
  }
  entry(key: string, version: number) {
    const row = this.store.get(
      "SELECT source_revision,metadata_json FROM native_history_files WHERE cache_key=? AND version=?",
      key,
      version,
    );
    if (!row) return;
    try {
      return {
        sourceRevision: row.source_revision as string,
        metadata: JSON.parse(row.metadata_json) as NativeSession,
      };
    } catch {
      this.invalidate(key);
      return;
    }
  }
  async load(key: string) {
    const row = this.store.get("SELECT payload FROM native_history_files WHERE cache_key=?", key);
    if (!row) return;
    try {
      const body = JSON.parse(
        (await decompress(row.payload, { maxOutputLength: 128 * 1024 * 1024 })).toString("utf8"),
      ) as { checkpoint: unknown; references: HistoryOutputRef[] };
      if (
        !Array.isArray(body.references) ||
        body.references.some(
          (ref) =>
            this.store.get("SELECT content_hash FROM tool_steps WHERE step_id=?", ref.stepId)
              ?.content_hash !== ref.fingerprint,
        )
      )
        return;
      return body.checkpoint;
    } catch {
      this.invalidate(key);
      return;
    }
  }
  receipt(instanceId: string, key: string) {
    const row = this.store.get(
      "SELECT source_revision,metadata_fingerprint FROM native_history_receipts WHERE instance_id=? AND cache_key=?",
      instanceId,
      key,
    );
    return row
      ? {
          sourceRevision: row.source_revision as string,
          metadataFingerprint: row.metadata_fingerprint as string,
        }
      : undefined;
  }
  reference(sessionId: string, externalTurnId: string, step: HistoryToolStep) {
    const turn = this.store.get(
      "SELECT turn_id,source FROM turns WHERE session_id=? AND external_turn_id=? AND role='assistant'",
      sessionId,
      externalTurnId,
    );
    if (!turn) return;
    const id = historyId(turn.turn_id, step.stepId);
    const row =
      turn.source === "external_sync"
        ? this.store.get("SELECT step_id,content_hash FROM tool_steps WHERE step_id=?", id)
        : this.store.get(
            "SELECT step_id,content_hash FROM tool_steps WHERE turn_id=? AND content_hash=? LIMIT 1",
            turn.turn_id,
            step.fingerprint,
          );
    return row?.content_hash === step.fingerprint
      ? { stepId: row.step_id as string, fingerprint: step.fingerprint }
      : undefined;
  }
  async acknowledge(input: Parameters<NativeHistoryCache["acknowledge"]>[0]) {
    const save = input.save;
    const payload = save
      ? await compress(JSON.stringify(redact({ checkpoint: save.checkpoint, references: save.references })))
      : undefined;
    // A later read can finish importing before an earlier read's compression.
    const write = save && save.ticket > (this.committed.get(input.key) ?? 0);
    this.store.transaction(() => {
      if (write) {
        this.store.run(
          `INSERT INTO native_history_files(cache_key,version,source_revision,metadata_json,payload,canonical_session_id,updated_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET version=excluded.version,source_revision=excluded.source_revision,
          metadata_json=excluded.metadata_json,payload=excluded.payload,canonical_session_id=excluded.canonical_session_id,updated_at=excluded.updated_at`,
          input.key,
          save.version,
          input.sourceRevision,
          JSON.stringify(redact(save.metadata)),
          payload!,
          input.sessionId,
          now(),
        );
      }
      if (this.store.get("SELECT cache_key FROM native_history_files WHERE cache_key=?", input.key))
        this.store.run(
          `INSERT INTO native_history_receipts(instance_id,cache_key,session_id,source_revision,metadata_fingerprint)
        VALUES(?,?,?,?,?) ON CONFLICT(instance_id,cache_key) DO UPDATE SET session_id=excluded.session_id,source_revision=excluded.source_revision,metadata_fingerprint=excluded.metadata_fingerprint`,
          input.instanceId,
          input.key,
          input.sessionId,
          input.sourceRevision,
          input.metadataFingerprint,
        );
    });
    if (write) this.committed.set(input.key, save.ticket);
  }
  invalidate(key: string) {
    this.store.run("DELETE FROM native_history_files WHERE cache_key=?", key);
    this.committed.delete(key);
  }
}
