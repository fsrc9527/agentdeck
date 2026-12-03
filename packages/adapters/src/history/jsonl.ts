import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { HubError } from "@agentdeck/protocol";

export interface JsonlEntry {
  value: unknown;
  byteOffset: number;
}
export interface JsonlBatch {
  entries: JsonlEntry[];
  invalidLineOffsets: number[];
  reset: boolean;
  hasMore: boolean;
  bytesRead: number;
}
export interface JsonlCheckpoint {
  version: 1;
  offset: number;
  identity: string;
  prefixLength: number;
  prefixHash: string;
  anchorLength: number;
  anchorHash: string;
  observed?: { revision: string; size: number; mtimeMs: number };
}
export const sourceRevision = (stat: Stats) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Byte cursors stay valid across partial lines and UTF-8 writes; no rereading the growing file. */
export class JsonlTail {
  private offset = 0;
  private pending = Buffer.alloc(0);
  private checkpoint = Buffer.alloc(0);
  private identity: string | undefined;
  private active: Promise<JsonlBatch> | undefined;
  private failure: HubError | undefined;
  private prefix = Buffer.alloc(0);
  private completeAnchor = Buffer.alloc(0);
  private resume: JsonlCheckpoint | undefined;
  private observed: { revision: string; size: number; mtimeMs: number } | undefined;
  constructor(
    readonly path: string,
    private readonly batchBytes = 256 * 1024,
    private readonly maxLineBytes = 16 * 1024 * 1024,
  ) {}

  get revision() {
    return this.observed?.revision;
  }
  checkpointState(): JsonlCheckpoint | undefined {
    if (!this.identity) return;
    const offset = this.offset - this.pending.length,
      prefix = this.prefix.subarray(0, Math.min(offset, 256));
    return {
      version: 1,
      offset,
      identity: this.identity,
      prefixLength: prefix.length,
      prefixHash: digest(prefix),
      anchorLength: this.completeAnchor.length,
      anchorHash: digest(this.completeAnchor),
      observed: this.observed ? { ...this.observed } : undefined,
    };
  }
  restore(state: JsonlCheckpoint) {
    if (
      state.version !== 1 ||
      !Number.isSafeInteger(state.offset) ||
      state.offset < 0 ||
      state.prefixLength !== Math.min(state.offset, 256) ||
      state.anchorLength !== Math.min(state.offset, 256)
    )
      throw new Error("Invalid native history cursor.");
    this.reset();
    this.offset = state.offset;
    this.identity = state.identity;
    this.resume = state;
    this.observed = state.observed ? { ...state.observed } : undefined;
  }

  read(): Promise<JsonlBatch> {
    // File watchers can report the same write more than once.
    if (this.active) return this.active;
    this.active = this.next().finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async next(): Promise<JsonlBatch> {
    const batch: JsonlBatch = {
      entries: [],
      invalidLineOffsets: [],
      reset: false,
      hasMore: false,
      bytesRead: 0,
    };
    let file;
    try {
      file = await open(this.path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (this.identity !== undefined) {
        this.reset();
        batch.reset = true;
      }
      return batch;
    }
    try {
      const stat = await file.stat();
      const identity = `${stat.dev}:${stat.ino}`;
      if ((this.identity !== undefined && this.identity !== identity) || stat.size < this.offset) {
        this.reset();
        batch.reset = true;
      }
      if (this.resume) {
        const state = this.resume,
          prefix = Buffer.alloc(state.prefixLength),
          anchor = Buffer.alloc(state.anchorLength);
        const first = await file.read(prefix, 0, prefix.length, 0),
          last = await file.read(anchor, 0, anchor.length, state.offset - anchor.length);
        if (
          first.bytesRead !== prefix.length ||
          last.bytesRead !== anchor.length ||
          digest(prefix) !== state.prefixHash ||
          digest(anchor) !== state.anchorHash
        ) {
          this.reset();
          batch.reset = true;
        } else {
          this.prefix = prefix;
          this.completeAnchor = anchor;
          this.checkpoint = anchor.subarray(-64);
          this.resume = undefined;
        }
      }
      if (this.observed && stat.size === this.observed.size && stat.mtimeMs !== this.observed.mtimeMs) {
        this.reset();
        batch.reset = true;
      }
      // Some desktop versions rewrite transcripts in place rather than atomically replacing them.
      if (this.checkpoint.length) {
        const previous = Buffer.allocUnsafe(this.checkpoint.length);
        const sampled = await file.read(previous, 0, previous.length, this.offset - previous.length);
        if (sampled.bytesRead !== previous.length || !previous.equals(this.checkpoint)) {
          this.reset();
          batch.reset = true;
        }
      }
      this.identity = identity;
      this.observed = { revision: sourceRevision(stat), size: stat.size, mtimeMs: stat.mtimeMs };
      if (this.failure) throw this.failure;
      const bytes = Math.min(this.batchBytes, Math.max(0, stat.size - this.offset));
      if (!bytes) return batch;
      const buffer = Buffer.allocUnsafe(bytes);
      const { bytesRead } = await file.read(buffer, 0, bytes, this.offset);
      const firstOffset = this.offset - this.pending.length;
      this.offset += bytesRead;
      if (this.prefix.length < 256)
        this.prefix = Buffer.concat([
          this.prefix,
          buffer.subarray(0, Math.min(bytesRead, 256 - this.prefix.length)),
        ]);
      this.checkpoint = Buffer.from(
        Buffer.concat([this.checkpoint, buffer.subarray(0, bytesRead)]).subarray(-64),
      );
      batch.bytesRead = bytesRead;
      batch.hasMore = this.offset < stat.size;
      const data = this.pending.length
        ? Buffer.concat([this.pending, buffer.subarray(0, bytesRead)])
        : buffer.subarray(0, bytesRead);
      let start = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
        if (end - start > this.maxLineBytes) throw this.lineTooLarge();
        const line = data.subarray(start, end).toString("utf8").trim();
        if (line) {
          try {
            batch.entries.push({ value: JSON.parse(line), byteOffset: firstOffset + start });
          } catch {
            batch.invalidLineOffsets.push(firstOffset + start);
          }
        }
        start = end + 1;
      }
      this.pending = Buffer.from(data.subarray(start));
      if (start)
        this.completeAnchor = Buffer.from(
          Buffer.concat([this.completeAnchor, data.subarray(0, start)]).subarray(-256),
        );
      if (this.pending.length > this.maxLineBytes) throw this.lineTooLarge();
      return batch;
    } finally {
      await file.close();
    }
  }

  private lineTooLarge() {
    return (this.failure ??= new HubError(
      "HISTORY_LINE_TOO_LARGE",
      "A native history record exceeded the per-line memory limit.",
      "Open the provider's native history for this record.",
    ));
  }
  private reset() {
    this.offset = 0;
    this.pending = Buffer.alloc(0);
    this.checkpoint = Buffer.alloc(0);
    this.prefix = Buffer.alloc(0);
    this.completeAnchor = Buffer.alloc(0);
    this.identity = undefined;
    this.failure = undefined;
    this.resume = undefined;
    this.observed = undefined;
  }
}
