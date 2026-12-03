import { appendFile, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlTail } from "../src/history/jsonl.js";

const temporaryRoot = await realpath(tmpdir());
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    expect(dirname(await realpath(directory))).toBe(temporaryRoot);
    await rm(directory, { recursive: true, force: true });
  }
});
async function fixture() {
  const directory = await mkdtemp(join(temporaryRoot, "agentdeck-history-test-"));
  directories.push(directory);
  return join(directory, "transcript.jsonl");
}

describe("Incremental native JSONL history", () => {
  it("waits for complete records across a split Chinese UTF-8 character without duplicating rows", async () => {
    const path = await fixture();
    const bytes = Buffer.from(JSON.stringify({ text: "协作容器" }) + "\n");
    const split = bytes.indexOf(Buffer.from("协")) + 1;
    await writeFile(path, bytes.subarray(0, split));
    const reader = new JsonlTail(path);
    expect((await reader.read()).entries).toEqual([]);
    await appendFile(path, bytes.subarray(split));
    expect((await reader.read()).entries).toEqual([{ value: { text: "协作容器" }, byteOffset: 0 }]);
    expect((await reader.read()).bytesRead).toBe(0);
    await appendFile(path, '{"next":true}\n');
    const [one, same] = await Promise.all([reader.read(), reader.read()]);
    expect(one).toBe(same);
    expect(one.entries).toEqual([{ value: { next: true }, byteOffset: bytes.length }]);
    expect((await reader.read()).entries).toEqual([]);
  });

  it("resets after truncation or atomic replacement and follows a newly created file", async () => {
    const path = await fixture();
    const reader = new JsonlTail(path);
    expect((await reader.read()).entries).toEqual([]);
    await writeFile(path, '{"long_original":1}\n');
    await reader.read();
    await writeFile(path, '{"new":2}\n');
    expect(await reader.read()).toMatchObject({
      reset: true,
      entries: [{ value: { new: 2 }, byteOffset: 0 }],
    });
    const replacement = path + ".replacement";
    await writeFile(replacement, '{"replacement":3}\n');
    await rename(replacement, path);
    expect(await reader.read()).toMatchObject({
      reset: true,
      entries: [{ value: { replacement: 3 }, byteOffset: 0 }],
    });
  });

  it("drains bounded batches, reports corrupt complete lines and preserves a partial final record", async () => {
    const path = await fixture();
    await writeFile(path, '{"a":1}\ninvalid\n{"b":2}\n{"partial":');
    const reader = new JsonlTail(path, 7);
    const entries = [],
      invalid = [];
    let batch;
    do {
      batch = await reader.read();
      entries.push(...batch.entries);
      invalid.push(...batch.invalidLineOffsets);
      expect(batch.bytesRead).toBeLessThanOrEqual(7);
    } while (batch.hasMore);
    expect(entries.map((e) => e.value)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(invalid).toEqual([8]);
    await appendFile(path, "true}\n");
    expect((await reader.read()).entries.map((e) => e.value)).toEqual([{ partial: true }]);
  });

  it("detects a transcript rewritten in place with a longer completed response", async () => {
    const path = await fixture();
    await writeFile(path, '{"answer":"partial"}\n');
    const reader = new JsonlTail(path);
    await reader.read();
    await writeFile(path, '{"answer":"completed response, rewritten in place"}\n');
    expect(await reader.read()).toMatchObject({
      reset: true,
      entries: [{ value: { answer: "completed response, rewritten in place" }, byteOffset: 0 }],
    });
  });

  it("rejects an oversized unfinished line before unbounded buffering", async () => {
    const path = await fixture();
    await writeFile(path, "x".repeat(64));
    const reader = new JsonlTail(path, 32, 16);
    await expect(reader.read()).rejects.toMatchObject({ code: "HISTORY_LINE_TOO_LARGE" });
    await expect(reader.read()).rejects.toMatchObject({ code: "HISTORY_LINE_TOO_LARGE" });
  });

  it("persists only the last complete boundary and resumes a split UTF-8 record after restart", async () => {
    const path = await fixture(),
      complete = '{"first":true}\n',
      next = Buffer.from(JSON.stringify({ text: "缓存私密片段中文" }) + "\n");
    const split = next.indexOf(Buffer.from("中")) + 1;
    await writeFile(path, Buffer.concat([Buffer.from(complete), next.subarray(0, split)]));
    const first = new JsonlTail(path);
    await first.read();
    const checkpoint = first.checkpointState()!;
    expect(checkpoint.offset).toBe(Buffer.byteLength(complete));
    expect(JSON.stringify(checkpoint)).not.toContain("私密");
    const resumed = new JsonlTail(path);
    resumed.restore(JSON.parse(JSON.stringify(checkpoint)));
    expect((await resumed.read()).entries).toEqual([]);
    await appendFile(path, next.subarray(split));
    expect((await resumed.read()).entries).toEqual([
      { value: { text: "缓存私密片段中文" }, byteOffset: Buffer.byteLength(complete) },
    ]);
    expect((await resumed.read()).entries).toEqual([]);
  });

  it("rejects stale persisted checkpoints after replacement and in-place edits", async () => {
    const path = await fixture(),
      original = JSON.stringify({ body: "a".repeat(800) }) + "\n";
    await writeFile(path, original);
    const first = new JsonlTail(path);
    await first.read();
    const checkpoint = first.checkpointState()!;
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(path, original.slice(0, 400) + "b" + original.slice(401));
    const rewritten = new JsonlTail(path);
    rewritten.restore(checkpoint);
    expect((await rewritten.read()).reset).toBe(true);
    const other = path + ".replacement";
    await writeFile(other, original);
    await rename(other, path);
    const replaced = new JsonlTail(path);
    replaced.restore(checkpoint);
    expect((await replaced.read()).reset).toBe(true);
  });
});
