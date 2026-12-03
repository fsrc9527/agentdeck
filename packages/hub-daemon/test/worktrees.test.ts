import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterRegistry, MockAdapter, type AdapterTurnRequest } from "@agentdeck/adapters";
import { Store } from "../src/db/store.js";
import { Hub } from "../src/hub.js";
import { registerSecret } from "../src/db/redact.js";
import { WorktreeService } from "../src/worktrees/service.js";
import type { ReviewView } from "@agentdeck/protocol";
import type { WorktreeRecord } from "../src/worktrees/types.js";

// These workflows launch dozens of real Git processes through Windows Job Objects.
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

let root: string, repo: string, hub: Hub, adapter: MockAdapter, instanceId: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "core.hooksPath=" + join(root, "empty-hooks"), "-c", "commit.gpgSign=false", ...args],
    { cwd, windowsHide: true, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
const write = (path: string, text: string | Buffer) => writeFileSync(path, text);
const input = (extra: Record<string, unknown> = {}) => ({
  instance_id: instanceId,
  prompt: "Record the isolated execution directory.",
  edit: true,
  isolation: "git_worktree",
  ...extra,
});
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "agentdeck-worktree-test-")));
  repo = join(root, "项目 with spaces");
  mkdirSync(repo);
  mkdirSync(join(root, "empty-hooks"));
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@localhost");
  git(repo, "config", "core.autocrlf", "false");
  write(join(repo, "file.txt"), "one\ntwo\nthree\n");
  write(join(repo, ".gitignore"), "ignored.cache\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "fixture");
  adapter = new MockAdapter(1);
  adapter.startTurn = async (req) => ({
    externalSessionId: req.externalSessionId ?? "fixture:" + req.sessionId,
    answer: req.cwd,
  });
  hub = new Hub(new Store(join(root, "hub.sqlite")), new AdapterRegistry([adapter]), {
    worktreeDirectory: join(root, "isolated"),
  });
  instanceId = (await hub.open({ agentType: "mock", cwd: repo })).instanceId;
});
afterEach(async () => {
  if (hub.store.db.isOpen) await hub.dispose();
  if (
    resolve(root).startsWith(resolve(tmpdir()) + "\\agentdeck-worktree-test-") ||
    resolve(root).startsWith(resolve(tmpdir()) + "/agentdeck-worktree-test-")
  )
    rmSync(root, { recursive: true, force: true });
});
async function isolated(extra: Record<string, unknown> = {}) {
  const task = await hub.admin("send", input(extra));
  if (task.status === "waiting_approval") hub.engine.approve(task.task_id, "once");
  const [result] = await hub.engine.wait([task.task_id], "all", 15);
  expect(result?.status, result?.error ?? undefined).toBe("succeeded");
  return { task: result!, record: hub.engine.worktrees!.record(result!.worktree_id!)! };
}
const preview = (record: WorktreeRecord) =>
  hub.admin("worktree_preview", { worktreeId: record.id }) as Promise<ReviewView>;
const merge = (review: ReviewView) =>
  hub.admin("worktree_merge", { reviewId: review.id, revision: review.revision }) as Promise<ReviewView>;

describe("real Git isolated workspaces", () => {
  it("approves a same-Desktop Worker in a Git worktree and keeps it on follow-up", async () => {
    hub.setRole(instanceId, "master");
    const identity = hub.registry.authenticate(hub.registry.credentials(instanceId));
    const first = await hub.call("hub_dispatch", input({ target: { strategy: "spawn_tab" } }), identity);
    expect(first.status).toBe("waiting_approval");
    hub.engine.approve(first.task_id, "session");
    const [completed] = await hub.engine.wait([first.task_id], "all", 15);
    expect(completed?.status).toBe("succeeded");
    expect(completed?.worktree_id).toBeTruthy();
    expect(completed?.cwd).not.toBe(repo);
    const next = await hub.call(
      "hub_control_task",
      {
        task_id: first.task_id,
        action: "follow_up",
        prompt: "Continue in this worktree.",
        wait_mode: "sync",
      },
      identity,
    );
    expect(next).toMatchObject({
      status: "succeeded",
      target_session_id: first.target_session_id,
      cwd: completed!.cwd,
      worktree_id: completed!.worktree_id,
    });
  });

  it("waits for approval, snapshots staged/unstaged/untracked files, and preserves HEAD and staging bytes", async () => {
    write(join(repo, "file.txt"), "staged\n");
    git(repo, "add", "file.txt");
    write(join(repo, "file.txt"), "current unstaged\n");
    write(join(repo, "未追踪.txt"), "untracked\n");
    write(join(repo, "ignored.cache"), "private cache");
    const index = readFileSync(join(repo, ".git", "index")),
      head = git(repo, "rev-parse", "HEAD");
    const task = await hub.admin("send", input());
    const planned = hub.engine.worktrees!.record(task.worktree_id!)!;
    expect(task.status).toBe("waiting_approval");
    expect(planned.status).toBe("planned");
    expect(existsSync(planned.path)).toBe(false);
    hub.engine.approve(task.task_id, "once");
    const [done] = await hub.engine.wait([task.task_id], "all", 15);
    expect(done?.status, done?.error ?? undefined).toBe("succeeded");
    const record = hub.engine.worktrees!.record(planned.id)!;
    expect(record.status).toBe("ready");
    expect(done?.cwd).toBe(record.path);
    expect(done?.source_cwd).toBe(repo);
    expect(readFileSync(join(record.path, "file.txt"), "utf8")).toBe("current unstaged\n");
    expect(readFileSync(join(record.path, "未追踪.txt"), "utf8")).toBe("untracked\n");
    expect(existsSync(join(record.path, "ignored.cache"))).toBe(false);
    expect(readFileSync(join(repo, ".git", "index"))).toEqual(index);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "branch", "--show-current")).toBe("main");
  });
  it("runs two isolated writers concurrently and resumes in the same native session and directory", async () => {
    const requests: AdapterTurnRequest[] = [];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    adapter.startTurn = async (req) => {
      requests.push(req);
      if (requests.length === 2) release();
      await Promise.race([
        barrier,
        new Promise((_, reject) => setTimeout(() => reject(new Error("writers were serialized")), 8000)),
      ]);
      write(join(req.cwd, "worker.txt"), req.sessionId);
      return { externalSessionId: req.externalSessionId ?? "fixture:" + req.sessionId, answer: req.cwd };
    };
    const a = await hub.admin("send", input()),
      b = await hub.admin("send", input());
    hub.engine.approve(a.task_id, "session");
    hub.engine.approve(b.task_id, "session");
    const results = await hub.engine.wait([a.task_id, b.task_id], "all", 20);
    expect(results.map((task) => task.status)).toEqual(["succeeded", "succeeded"]);
    expect(requests[0]?.cwd).not.toBe(requests[1]?.cwd);
    expect(existsSync(join(repo, "worker.txt"))).toBe(false);
    const next = await hub.admin(
      "send",
      input({
        isolation: undefined,
        target: { strategy: "resume_session", session_id: a.target_session_id },
      }),
    );
    const [done] = await hub.engine.wait([next.task_id], "all", 10);
    expect(done?.status).toBe("succeeded");
    expect(done?.worktree_id).toBe(a.worktree_id);
    expect(requests[2]?.cwd).toBe(requests[0]?.cwd);
    expect(requests[2]?.externalSessionId).toBe("fixture:" + a.target_session_id);
  }, 30000);
  it("merges independent changes without committing or changing the user's staging area, including a later worker follow-up", async () => {
    const { record } = await isolated();
    write(join(record.path, "worker.txt"), "worker round one\n");
    write(join(repo, "human.txt"), "human staged\n");
    git(repo, "add", "human.txt");
    write(join(repo, "human.txt"), "human unstaged\n");
    const index = readFileSync(join(repo, ".git", "index")),
      head = git(repo, "rev-parse", "HEAD");
    let review = await preview(record);
    expect(review.status).toBe("ready");
    expect(existsSync(join(repo, "worker.txt"))).toBe(false);
    review = await merge(review);
    expect(review.status).toBe("applied");
    expect(readFileSync(join(repo, "worker.txt"), "utf8")).toBe("worker round one\n");
    expect(readFileSync(join(repo, "human.txt"), "utf8")).toBe("human unstaged\n");
    expect(readFileSync(join(repo, ".git", "index"))).toEqual(index);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    write(join(record.path, "worker.txt"), "worker round two\n");
    review = await preview(record);
    expect(review.status).toBe("ready");
    await merge(review);
    expect(readFileSync(join(repo, "worker.txt"), "utf8")).toBe("worker round two\n");
    expect(readFileSync(join(repo, ".git", "index"))).toEqual(index);
  });
  it("keeps text conflicts out of the original files, resolves a reviewed revision, and rejects outdated revisions", async () => {
    const { record } = await isolated();
    write(join(record.path, "file.txt"), "worker\n");
    write(join(repo, "file.txt"), "human\n");
    let review = await preview(record);
    expect(review.status).toBe("conflicts");
    expect(review.conflicts.map((conflict) => conflict.path)).toContain("file.txt");
    await expect(merge(review)).rejects.toMatchObject({ code: "UNRESOLVED_CONFLICTS" });
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("human\n");
    const before = review.revision;
    review = await hub.admin("worktree_resolve", {
      reviewId: review.id,
      revision: before,
      path: "file.txt",
      choice: "text",
      text: "combined 中文\n",
    });
    expect(review.status).toBe("ready");
    await expect(
      hub.admin("worktree_merge", { reviewId: review.id, revision: before }),
    ).rejects.toMatchObject({ code: "REVIEW_CHANGED" });
    await merge(review);
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("combined 中文\n");
  });
  it("detects source changes, worker changes and staging changes after review before applying any patch", async () => {
    const { record } = await isolated();
    write(join(record.path, "file.txt"), "worker\n");
    let review = await preview(record);
    write(join(repo, "human-late.txt"), "late\n");
    await expect(merge(review)).rejects.toMatchObject({ code: "REVIEW_STALE" });
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    review = await preview(record);
    write(join(record.path, "worker-late.txt"), "late\n");
    await expect(merge(review)).rejects.toMatchObject({ code: "REVIEW_STALE" });
    review = await preview(record);
    git(repo, "add", "human-late.txt");
    await expect(merge(review)).rejects.toMatchObject({ code: "REVIEW_STALE" });
  });
  it("keeps CRLF checkout policy consistent when a conflict is resolved manually", async () => {
    git(repo, "config", "core.autocrlf", "true");
    write(join(repo, "file.txt"), "initial\r\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "CRLF fixture");
    const { record } = await isolated();
    write(join(record.path, "file.txt"), "worker\r\n");
    write(join(repo, "file.txt"), "human\r\n");
    let review = await preview(record);
    review = await hub.admin("worktree_resolve", {
      reviewId: review.id,
      revision: review.revision,
      path: "file.txt",
      choice: "text",
      text: "merged\r\n",
    });
    await merge(review);
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("merged\r\n");
  });
  it("redacts credentials in previews and blocks editing their redacted representation", async () => {
    const secret = "fixture-private-value-824169";
    registerSecret(secret);
    const { record } = await isolated();
    write(join(record.path, "file.txt"), "worker " + secret + "\n");
    write(join(repo, "file.txt"), "human " + secret + "\n");
    const review = await preview(record);
    expect(review.diff).not.toContain(secret);
    const content = await hub.admin("worktree_content", {
      reviewId: review.id,
      path: "file.txt",
      side: "result",
    });
    expect(content.redacted).toBe(true);
    expect(content.editable).toBe(false);
    expect(content.text).not.toContain(secret);
    await expect(
      hub.admin("worktree_resolve", {
        reviewId: review.id,
        revision: review.revision,
        path: "file.txt",
        choice: "text",
        text: content.text,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_TEXT_UNAVAILABLE" });
    const resolved = await hub.admin("worktree_resolve", {
      reviewId: review.id,
      revision: review.revision,
      path: "file.txt",
      choice: "agent",
    });
    await merge(resolved);
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("worker " + secret + "\n");
  });
  it("applies deletions, renames, binary content, Unicode paths and CRLF without using the source index", async () => {
    write(join(repo, "delete.txt"), "delete\n");
    write(join(repo, "old name.txt"), "rename\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "more files");
    const { record } = await isolated();
    rmSync(join(record.path, "delete.txt"));
    write(join(record.path, "新 name.txt"), readFileSync(join(record.path, "old name.txt")));
    rmSync(join(record.path, "old name.txt"));
    write(join(record.path, "binary.bin"), Buffer.from([0, 1, 2, 255, 0]));
    write(join(record.path, "windows.txt"), "first\r\nsecond\r\n");
    const index = readFileSync(join(repo, ".git", "index"));
    const review = await preview(record);
    expect(
      (await hub.admin("worktree_content", { reviewId: review.id, path: "binary.bin", side: "agent" }))
        .binary,
    ).toBe(true);
    await merge(review);
    expect(existsSync(join(repo, "delete.txt"))).toBe(false);
    expect(existsSync(join(repo, "old name.txt"))).toBe(false);
    expect(readFileSync(join(repo, "新 name.txt"), "utf8")).toBe("rename\n");
    expect(readFileSync(join(repo, "binary.bin"))).toEqual(Buffer.from([0, 1, 2, 255, 0]));
    expect(readFileSync(join(repo, "windows.txt"), "utf8")).toBe("first\r\nsecond\r\n");
    expect(readFileSync(join(repo, ".git", "index"))).toEqual(index);
  });
  it("retains isolated work after cancellation and prevents resuming after explicit removal", async () => {
    const { record, task } = await isolated();
    write(join(record.path, "retained.txt"), "keep\n");
    let entered!: () => void;
    const writing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    adapter.startTurn = async (req) => {
      entered();
      await new Promise<void>((_, reject) => {
        req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
      });
      return { externalSessionId: "unused", answer: "unused" };
    };
    const pending = await hub.admin(
      "send",
      input({
        isolation: undefined,
        target: { strategy: "resume_session", session_id: task.target_session_id },
      }),
    );
    hub.engine.approve(pending.task_id, "once");
    await writing;
    await expect(preview(record)).rejects.toMatchObject({ code: "WORKTREE_BUSY" });
    const live = await hub.admin("worktree_changes", { worktreeId: record.id });
    expect(live.diff).toContain("+keep");
    expect(live.files.map((file: any) => file.path)).toContain("retained.txt");
    expect(hub.store.get("SELECT COUNT(*) AS total FROM worktree_reviews")?.total).toBe(0);
    expect((await hub.engine.cancel(pending.task_id)).status).toBe("cancelled");
    expect(readFileSync(join(record.path, "retained.txt"), "utf8")).toBe("keep\n");
    await expect(
      hub.admin(
        "send",
        input({
          target: { strategy: "resume_session", session_id: task.target_session_id },
          isolation: "shared",
        }),
      ),
    ).rejects.toMatchObject({ code: "SESSION_ISOLATION_MISMATCH" });
    const result = await hub.admin("worktree_remove", { worktreeId: record.id });
    expect(result.status).toBe("removed");
    expect(existsSync(record.path)).toBe(false);
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(record.id);
    expect(git(repo, "for-each-ref", "--format=%(refname)", `refs/agentdeck/${record.id}/`)).toBe("");
    await expect(
      hub.admin(
        "send",
        input({
          target: { strategy: "resume_session", session_id: task.target_session_id },
          isolation: undefined,
        }),
      ),
    ).rejects.toMatchObject({ code: "WORKTREE_REMOVED" });
    await hub.close(instanceId);
    await expect(preview(record)).rejects.toMatchObject({ code: "AGENT_NOT_OPEN" });
  });
  it("holds isolated snapshot creation behind an active shared writer", async () => {
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>((resolve) => {
        release = resolve;
      }),
      started = new Promise<void>((resolve) => {
        entered = resolve;
      });
    adapter.startTurn = async (req) => {
      if (req.cwd === repo) {
        entered();
        await barrier;
        write(join(repo, "shared.txt"), "shared finished\n");
      }
      return { externalSessionId: "fixture:" + req.sessionId, answer: req.cwd };
    };
    const shared = await hub.admin("send", input({ isolation: "shared" }));
    hub.engine.approve(shared.task_id, "once");
    await started;
    const isolatedTask = await hub.admin("send", input());
    hub.engine.approve(isolatedTask.task_id, "once");
    expect(hub.store.task(isolatedTask.task_id)?.status).toBe("queued");
    expect(hub.engine.worktrees!.record(isolatedTask.worktree_id)?.status).toBe("planned");
    release();
    const results = await hub.engine.wait([shared.task_id, isolatedTask.task_id], "all", 15);
    expect(results.map((task) => task.status)).toEqual(["succeeded", "succeeded"]);
    expect(readFileSync(join(results[1]!.cwd, "shared.txt"), "utf8")).toBe("shared finished\n");
  });
  it("refuses cleanup if the Git ownership lock was modified", async () => {
    const { record } = await isolated();
    git(repo, "worktree", "unlock", record.path);
    git(repo, "worktree", "lock", "--reason", "someone else", record.path);
    await expect(hub.admin("worktree_remove", { worktreeId: record.id })).rejects.toMatchObject({
      code: "WORKTREE_OWNERSHIP_CHANGED",
    });
    expect(existsSync(record.path)).toBe(true);
  });
  it("handles structured rename/delete and binary conflicts using exact Agent versions", async () => {
    write(join(repo, "binary.bin"), Buffer.from([0, 1, 2]));
    git(repo, "add", ".");
    git(repo, "commit", "-m", "binary fixture");
    const { record } = await isolated();
    git(record.path, "mv", "file.txt", "renamed 中文.txt");
    rmSync(join(repo, "file.txt"));
    write(join(record.path, "binary.bin"), Buffer.from([0, 3, 4]));
    write(join(repo, "binary.bin"), Buffer.from([0, 5, 6]));
    let review = await preview(record);
    expect(review.status).toBe("conflicts");
    expect(review.conflicts.some((conflict) => conflict.types.includes("CONFLICT (rename/delete)"))).toBe(
      true,
    );
    for (const conflict of [...review.conflicts])
      review = await hub.admin("worktree_resolve", {
        reviewId: review.id,
        revision: review.revision,
        path: conflict.path,
        choice: "agent",
      });
    await merge(review);
    expect(existsSync(join(repo, "file.txt"))).toBe(false);
    expect(readFileSync(join(repo, "renamed 中文.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(readFileSync(join(repo, "binary.bin"))).toEqual(Buffer.from([0, 3, 4]));
  });
  it("snapshots an unborn repository and works with split indexes without modifying their bytes", async () => {
    git(repo, "update-index", "--split-index");
    const index = readFileSync(join(repo, ".git", "index"));
    const { record } = await isolated();
    expect(readFileSync(join(record.path, "file.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(readFileSync(join(repo, ".git", "index"))).toEqual(index);
    const unborn = join(root, "unborn");
    mkdirSync(unborn);
    git(unborn, "init");
    git(unborn, "config", "core.autocrlf", "false");
    write(join(unborn, "new.txt"), "no commits\n");
    const other = await isolated({ cwd: unborn });
    expect(readFileSync(join(other.record.path, "new.txt"), "utf8")).toBe("no commits\n");
    expect(existsSync(join(unborn, ".git", "index"))).toBe(false);
  });
  it("persists reviews and marks an interrupted merge for inspection instead of replaying it", async () => {
    const { record } = await isolated();
    write(join(record.path, "file.txt"), "worker\n");
    const review = await preview(record);
    hub.store.run(
      "UPDATE worktree_reviews SET status='applying',state_json=? WHERE review_id=?",
      JSON.stringify({ ...review, status: "applying" }),
      review.id,
    );
    new WorktreeService(hub.store, join(root, "isolated"));
    const recovered = await hub.admin("worktree_view", { reviewId: review.id });
    expect(recovered.status).toBe("interrupted");
    await expect(merge(recovered)).rejects.toMatchObject({ code: "REVIEW_CHANGED" });
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    hub.store.run("UPDATE sessions SET cwd=? WHERE session_id=?", repo, record.sessionId);
    new WorktreeService(hub.store, join(root, "isolated"));
    expect(hub.store.session(record.sessionId)?.cwd).toBe(record.cwd);
  });
});
