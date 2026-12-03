import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { WindowBackend, WindowPlacement } from "./types.js";
import type { DockJournal } from "./controller.js";

/** Recovery only: HWND values are never reused as live bindings across application launches. */
export class WindowJournal implements DockJournal {
  constructor(private readonly path: string) {}
  save(snapshots: WindowPlacement[]) {
    if (!snapshots.length) {
      rmSync(this.path, { force: true });
      return;
    }
    const temporary = this.path + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temporary, JSON.stringify({ schema: 2, windows: snapshots }), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  recover(backend: Pick<WindowBackend, "restore">) {
    let record;
    try {
      record = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("窗口恢复记录无法读取，请保留该文件后重试。");
    }
    if (record?.schema !== 2 || !Array.isArray(record.windows)) throw new Error("窗口恢复记录的格式无效。");
    for (const snapshot of record.windows) {
      if (
        !snapshot?.window ||
        typeof snapshot.window.id !== "string" ||
        !/^[a-f\d]{1,16}$/i.test(snapshot.window.id) ||
        !Number.isSafeInteger(snapshot.window.processId) ||
        snapshot.window.processId <= 0 ||
        typeof snapshot.window.startedAt !== "string" ||
        typeof snapshot.window.executable !== "string" ||
        typeof snapshot.window.visible !== "boolean" ||
        typeof snapshot.placement !== "string" ||
        typeof snapshot.topmost !== "boolean" ||
        !validStyle(snapshot.style) ||
        !validStyle(snapshot.exStyle) ||
        typeof snapshot.embedded !== "boolean"
      )
        throw new Error("窗口恢复记录缺少必要信息。");
    }
    const remaining: WindowPlacement[] = [];
    let firstError: unknown;
    for (const snapshot of record.windows) {
      try {
        backend.restore(snapshot);
      } catch (error) {
        firstError ??= error;
        remaining.push(snapshot);
      }
    }
    this.save(remaining);
    if (remaining.length)
      throw new Error("部分窗口暂时无法恢复。 " + (firstError as Error).message, { cause: firstError });
  }
}

function validStyle(value: unknown) {
  return typeof value === "string" && /^\d{1,10}$/.test(value) && Number(value) <= 0xffffffff;
}
