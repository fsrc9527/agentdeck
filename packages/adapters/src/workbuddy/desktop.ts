import { lstatSync, readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HubError } from "@agentdeck/protocol";
import { configDirectory } from "./sidecar.js";

export function currentAccountId() {
  const file = join(configDirectory, "storage", "skeleton", "account-snapshot.json");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.size <= 4096) {
    try {
      const account = JSON.parse(readFileSync(file, "utf8")).primary;
      if (
        account?.version === 1 &&
        typeof account.uid === "string" &&
        account.uid.trim() &&
        Number.isFinite(account.savedAt) &&
        Date.now() - account.savedAt < 30 * 86400000
      )
        return account.uid as string;
    } catch {}
  }
  throw new HubError(
    "WORKBUDDY_ACCOUNT_UNAVAILABLE",
    "WorkBuddy's active account identity is unavailable.",
    "Sign in to WorkBuddy and open a local workspace.",
  );
}

export function projectDirectory(cwd: string) {
  const normalized = cwd
    .replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
    .replace(/[\\/:-]+/g, "-")
    .replace(/^-|-$/g, "");
  const bytes = Buffer.from(normalized);
  if (bytes.length <= 255) return normalized;
  let hash = 5381;
  for (const byte of bytes) hash = (33 * hash) ^ byte;
  let prefix = "";
  let size = 0;
  for (const character of normalized) {
    size += Buffer.byteLength(character);
    if (size > 180) break;
    prefix += character;
  }
  return prefix + "-" + (hash >>> 0).toString(36);
}

export function registerDesktopSession(input: {
  accountId: string;
  sessionId: string;
  cwd: string;
  prompt: string;
  startedAt: number;
  model?: string;
  updateModel: boolean;
}) {
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(input.sessionId))
    throw new Error("WorkBuddy returned an invalid session ID.");
  if (currentAccountId() !== input.accountId)
    throw new Error("The active WorkBuddy account changed during the task.");
  const transcript = join(
    configDirectory,
    "projects",
    projectDirectory(input.cwd),
    input.sessionId + ".jsonl",
  );
  if (!lstatSync(transcript, { throwIfNoEntry: false })?.isFile())
    throw new Error("WorkBuddy did not save its native transcript.");
  const path = join(configDirectory, "workbuddy.db");
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
    throw new Error("The WorkBuddy session database is unavailable.");
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    try {
      const now = Date.now();
      const title = "AgentDeck · " + [...input.prompt.replace(/\s+/g, " ").trim()].slice(0, 72).join("");
      const workspace = input.cwd.replaceAll("\\", "/");
      const inserted = database
        .prepare(
          `INSERT INTO sessions(id,user_id,cwd,title,status,created_at,updated_at,last_activity_at,transport,source_mode,mode,model)
        VALUES(?,?,?,?,'completed',?,?,?,'local','craft','craft',?) ON CONFLICT(id) DO NOTHING`,
        )
        .run(
          input.sessionId,
          input.accountId,
          workspace,
          title,
          input.startedAt,
          now,
          now,
          input.model ?? null,
        );
      if (!inserted.changes) {
        const existing = database
          .prepare("SELECT user_id,cwd,transport,status,deleted_at FROM sessions WHERE id=?")
          .get(input.sessionId)!;
        if (
          existing.user_id !== input.accountId ||
          existing.transport !== "local" ||
          win32.normalize(String(existing.cwd)).toLowerCase() !== win32.normalize(workspace).toLowerCase()
        )
          throw new Error("The WorkBuddy session belongs to another account or workspace.");
        if (existing.deleted_at !== null || String(existing.status).toLowerCase() === "archived")
          throw new Error("This WorkBuddy session was archived or deleted.");
        database
          .prepare(
            `UPDATE sessions SET model=CASE WHEN updated_at<=? THEN COALESCE(?,model) ELSE model END,
          updated_at=MAX(updated_at,?),last_activity_at=MAX(COALESCE(last_activity_at,0),?) WHERE id=?`,
          )
          .run(input.startedAt, input.updateModel ? (input.model ?? null) : null, now, now, input.sessionId);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
}
