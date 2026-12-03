import { afterEach, describe, expect, it, vi } from "vitest";
import { WarmPool, type WarmWorker } from "../src/warm-pool.js";

const pools: WarmPool[] = [];
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.dispose();
  vi.useRealTimers();
});
function fixture(ttl = 180000, maxIdle = 6) {
  const pool = new WarmPool(ttl, maxIdle);
  pools.push(pool);
  const workers: Array<WarmWorker & { close: ReturnType<typeof vi.fn>; alive: boolean }> = [];
  const create = () => {
    const worker = {
      alive: true,
      isAlive() {
        return this.alive;
      },
      close: vi.fn(async () => {
        worker.alive = false;
      }),
    };
    workers.push(worker);
    return worker;
  };
  const take = (session = "session", signature = "read", scope = "agent") =>
    pool.acquire(scope, session, "fixture", signature, create, new AbortController().signal);
  return { pool, workers, take };
}
describe("Warm native worker pool", () => {
  it("creates lazily, reuses a session exclusively and expires at its idle deadline", async () => {
    vi.useFakeTimers();
    const f = fixture();
    expect(f.workers).toHaveLength(0);
    const first = await f.take();
    await expect(f.take()).rejects.toMatchObject({ code: "SESSION_BUSY" });
    await first.release();
    await vi.advanceTimersByTimeAsync(179999);
    expect(f.workers[0]!.close).not.toHaveBeenCalled();
    const resumed = await f.take();
    expect(resumed.reused).toBe(true);
    expect(resumed.value).toBe(first.value);
    await vi.advanceTimersByTimeAsync(180000);
    expect(f.workers[0]!.close).not.toHaveBeenCalled();
    await resumed.release();
    await vi.advanceTimersByTimeAsync(180000);
    expect(f.workers[0]!.close).toHaveBeenCalledOnce();
    expect(f.pool.metrics().idle).toBe(0);
  });
  it("restarts for changed permissions or a dead process and never shares sessions or instances", async () => {
    const f = fixture(),
      first = await f.take();
    await first.release();
    const edit = await f.take("session", "edit");
    expect(edit.reused).toBe(false);
    expect(f.workers[0]!.close).toHaveBeenCalledOnce();
    await edit.release();
    f.workers[1]!.alive = false;
    const replacement = await f.take("session", "edit");
    expect(replacement.reused).toBe(false);
    const otherSession = await f.take("other", "edit"),
      otherAgent = await f.take("session", "edit", "other-agent");
    expect(new Set([replacement.value, otherSession.value, otherAgent.value]).size).toBe(3);
  });
  it("retires unsuccessful workers, closes idle instances immediately and bounds the total idle set", async () => {
    vi.useFakeTimers();
    const f = fixture(180000, 2);
    const failed = await f.take();
    await failed.release(false);
    expect(f.workers[0]!.close).toHaveBeenCalledOnce();
    for (const id of ["one", "two", "three"]) {
      const worker = await f.take(id);
      await worker.release();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(f.pool.metrics().idle).toBe(2);
    expect(f.workers[1]!.close).toHaveBeenCalledOnce();
    await f.pool.closeScope("agent");
    expect(f.pool.metrics().idle).toBe(0);
    expect(f.workers.every((worker) => worker.close.mock.calls.length === 1)).toBe(true);
  });
  it("does not create another process after cancellation or closure while a previous process is stopping", async () => {
    const f = fixture(),
      first = await f.take();
    await first.release();
    const stopped = Promise.withResolvers<void>();
    f.workers[0]!.close.mockImplementation(async () => {
      await stopped.promise;
    });
    const controller = new AbortController(),
      replacement = f.pool.acquire(
        "agent",
        "session",
        "fixture",
        "edit",
        () => {
          throw new Error("Must not spawn");
        },
        controller.signal,
      );
    const rejected = expect(replacement).rejects.toThrow();
    controller.abort(new Error("Cancelled"));
    const closing = f.pool.closeScope("agent");
    stopped.resolve();
    await closing;
    await rejected;
    expect(f.workers).toHaveLength(1);
  });
  it("disables retention when configured with zero TTL and cannot reopen a disposed pool", async () => {
    const f = fixture(0),
      worker = await f.take();
    await worker.release();
    expect(f.pool.metrics().idle).toBe(0);
    await f.pool.dispose();
    await expect(f.take()).rejects.toThrow("closed");
  });
});
