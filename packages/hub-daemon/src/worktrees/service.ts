import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  HubError,
  type Conflict,
  type ConflictResolution,
  type GitSnapshot,
  type ReviewContent,
  type ReviewFile,
  type ReviewSide,
  type ReviewView,
  type WorktreeChanges,
  type WorktreeReview,
  type WorktreeSummary,
} from "@agentdeck/protocol";
import { Store, now } from "../db/store.js";
import { redactText } from "../db/redact.js";
import { writePrivateFile } from "../private-file.js";
import { Git } from "./git.js";
import type { WorktreeRecord } from "./types.js";

const oid = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep));
};
const same = (a: string, b: string) =>
  process.platform === "win32"
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b);
const digest = (path: string) =>
  existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "absent";
const identical = (a: GitSnapshot, b: GitSnapshot) =>
  a.tree === b.tree && a.head === b.head && a.indexHash === b.indexHash;

/** Owns only its registered detached worktrees. Source files are written solely by apply(). */
export class WorktreeService {
  readonly directory: string;
  readonly git: Git;
  constructor(
    readonly store: Store,
    directory: string,
  ) {
    mkdirSync(directory, { recursive: true });
    this.directory = realpathSync(directory);
    const hooks = join(this.directory, "_hooks");
    mkdirSync(hooks, { recursive: true });
    this.git = new Git(hooks);
    for (const row of this.store.all("SELECT state_json FROM worktrees WHERE status='ready'")) {
      const record = JSON.parse(row.state_json) as WorktreeRecord;
      // Recover the crash boundary between finishing Git setup and updating its session.
      this.store.run(
        "UPDATE sessions SET cwd=? WHERE session_id=? AND cwd=?",
        record.cwd,
        record.sessionId,
        record.sourceCwd,
      );
    }
    for (const row of this.store.all("SELECT state_json FROM worktrees WHERE status='preparing'")) {
      const record = JSON.parse(row.state_json) as WorktreeRecord;
      this.save({
        ...record,
        status: "error",
        error: "Preparation was interrupted. The retained worktree can be inspected or removed.",
      });
    }
    for (const row of this.store.all("SELECT state_json FROM worktree_reviews WHERE status='applying'")) {
      const review = JSON.parse(row.state_json) as WorktreeReview;
      this.saveReview({ ...review, status: "interrupted", revision: review.revision + 1 });
    }
  }
  record(id: string) {
    const row = this.store.get("SELECT state_json FROM worktrees WHERE worktree_id=?", id);
    return row ? (JSON.parse(row.state_json) as WorktreeRecord) : undefined;
  }
  forSession(sessionId: string) {
    const row = this.store.get("SELECT worktree_id FROM worktrees WHERE session_id=?", sessionId);
    return row ? this.record(row.worktree_id) : undefined;
  }
  list(instanceIds: string[]): WorktreeSummary[] {
    if (!instanceIds.length) return [];
    return this.store
      .all(
        `SELECT state_json FROM worktrees WHERE instance_id IN (${instanceIds.map(() => "?").join(",")}) ORDER BY rowid DESC`,
        ...instanceIds,
      )
      .map((row) => this.summary(JSON.parse(row.state_json)));
  }
  private summary(record: WorktreeRecord): WorktreeSummary {
    const { commonDirectory, base, ...summary } = record;
    return summary;
  }
  private save(record: WorktreeRecord) {
    record.updatedAt = now();
    this.store.run(
      "INSERT INTO worktrees(worktree_id,session_id,instance_id,status,state_json) VALUES(?,?,?,?,?) ON CONFLICT(worktree_id) DO UPDATE SET status=excluded.status,state_json=excluded.state_json",
      record.id,
      record.sessionId,
      record.instanceId,
      record.status,
      JSON.stringify(record),
    );
    return record;
  }
  private saveReview(review: WorktreeReview) {
    this.store.run(
      "INSERT INTO worktree_reviews(review_id,worktree_id,status,state_json) VALUES(?,?,?,?) ON CONFLICT(review_id) DO UPDATE SET status=excluded.status,state_json=excluded.state_json",
      review.id,
      review.worktreeId,
      review.status,
      JSON.stringify(review),
    );
    return review;
  }
  private require(id: string) {
    const record = this.record(id);
    if (!record) throw new HubError("WORKTREE_NOT_FOUND", "This isolated workspace does not exist.");
    if (record.status === "removed")
      throw new HubError(
        "WORKTREE_REMOVED",
        "This workspace has been removed. Open a new session to continue.",
      );
    return record;
  }
  private review(id: string) {
    const row = this.store.get("SELECT state_json FROM worktree_reviews WHERE review_id=?", id);
    if (!row) throw new HubError("REVIEW_NOT_FOUND", "This review does not exist.");
    return JSON.parse(row.state_json) as WorktreeReview;
  }
  reviewWorktree(id: string) {
    return this.require(this.review(id).worktreeId);
  }
  private currentReview(id: string, revision: number) {
    const review = this.review(id),
      record = this.require(review.worktreeId);
    if (
      record.lastReviewId !== id ||
      review.revision !== revision ||
      !["ready", "conflicts"].includes(review.status)
    )
      throw new HubError("REVIEW_CHANGED", "The review has changed. Refresh it before continuing.");
    return { review, record };
  }
  async inspect(cwd: string, signal?: AbortSignal) {
    const sourceCwd = realpathSync(cwd);
    const sourceRoot = realpathSync(
      await this.git.text(sourceCwd, ["rev-parse", "--show-toplevel"], { signal }),
    );
    const commonDirectory = realpathSync(
      await this.git.text(sourceRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        signal,
      }),
    );
    if (inside(sourceRoot, this.directory) || inside(this.directory, sourceRoot))
      throw new HubError(
        "WORKTREE_STORAGE_OVERLAP",
        "The isolated-workspace storage must be outside the source repository.",
      );
    if (await this.git.text(sourceRoot, ["ls-files", "--unmerged"], { signal }))
      throw new HubError(
        "SOURCE_INDEX_UNMERGED",
        "Resolve the source repository's existing Git conflicts first.",
      );
    return { sourceCwd, sourceRoot, commonDirectory };
  }
  plan(instanceId: string, sessionId: string, project: Awaited<ReturnType<WorktreeService["inspect"]>>) {
    const id = randomUUID(),
      path = join(this.directory, id, "workspace");
    return this.save({
      id,
      instanceId,
      sessionId,
      ...project,
      path,
      cwd: join(path, relative(project.sourceRoot, project.sourceCwd)),
      status: "planned",
      base: null,
      lastReviewId: null,
      error: null,
      createdAt: now(),
      updatedAt: now(),
    });
  }
  private container(record: WorktreeRecord) {
    const path = join(this.directory, record.id);
    if (
      !/^[0-9a-f-]{36}$/.test(record.id) ||
      !same(record.path, join(path, "workspace")) ||
      !inside(this.directory, path)
    )
      throw new HubError("WORKTREE_PATH_INVALID", "The registered workspace path is invalid.");
    if (existsSync(path) && (!same(realpathSync(path), path) || lstatSync(path).isSymbolicLink()))
      throw new HubError(
        "WORKTREE_PATH_CHANGED",
        "The managed workspace directory was replaced or redirected.",
      );
    return path;
  }
  private async source(record: WorktreeRecord) {
    this.container(record);
    const common = realpathSync(
      await this.git.text(record.sourceRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    );
    if (!same(common, record.commonDirectory) || !same(realpathSync(record.sourceRoot), record.sourceRoot))
      throw new HubError("SOURCE_REPOSITORY_CHANGED", "The source repository was moved or replaced.");
  }
  private async registered(record: WorktreeRecord, required = true) {
    await this.source(record);
    const parts = (await this.git.text(record.sourceRoot, ["worktree", "list", "--porcelain", "-z"])).split(
      "\0\0",
    );
    const fields = parts
      .map((part) => part.split("\0"))
      .find(
        (entries) =>
          entries.includes("worktree " + record.path.replaceAll("\\", "/")) ||
          entries.some((entry) => entry.startsWith("worktree ") && same(entry.slice(9), record.path)),
      );
    if (!fields) {
      if (required)
        throw new HubError(
          "WORKTREE_REGISTRATION_LOST",
          "The isolated workspace is no longer registered with Git.",
        );
      return false;
    }
    if (!fields.includes("locked AgentDeck:" + record.id))
      throw new HubError(
        "WORKTREE_OWNERSHIP_CHANGED",
        "The workspace's Git ownership lock was changed. It will not be removed automatically.",
      );
    if (
      existsSync(record.path) &&
      (!same(realpathSync(record.path), record.path) || lstatSync(record.path).isSymbolicLink())
    )
      throw new HubError("WORKTREE_PATH_CHANGED", "The isolated workspace was redirected.");
    if (existsSync(record.path)) {
      const common = realpathSync(
        await this.git.text(record.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      );
      if (!same(common, record.commonDirectory))
        throw new HubError(
          "WORKTREE_REPOSITORY_CHANGED",
          "This directory no longer belongs to the registered repository.",
        );
    }
    return true;
  }
  private async indexPath(cwd: string) {
    return this.git.text(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  }
  private async snapshot(
    record: WorktreeRecord,
    cwd: string,
    label: string,
    signal?: AbortSignal,
    makeCommit = true,
  ): Promise<GitSnapshot> {
    const container = this.container(record);
    mkdirSync(container, { recursive: true });
    const index = join(container, "snapshot-" + randomUUID() + ".index"),
      realIndex = await this.indexPath(cwd);
    const indexHash = digest(realIndex),
      env = { GIT_INDEX_FILE: index };
    try {
      if (existsSync(realIndex)) copyFileSync(realIndex, index);
      else await this.git.run(cwd, ["read-tree", "--empty"], { env, signal });
      // Stage into a private index, including tracked and nonignored untracked files.
      await this.git.run(cwd, ["-c", "core.splitIndex=false", "add", "--all", "--", "."], { env, signal });
      const tree = await this.git.text(cwd, ["write-tree"], { env, signal });
      if (!makeCommit) {
        if (digest(realIndex) !== indexHash)
          throw new HubError(
            "GIT_INDEX_CHANGED",
            "The Agent changed its Git staging area during refresh. The next live update will retry.",
          );
        return { tree, commit: "", head: null, indexHash };
      }
      const headResult = await this.git.run(cwd, ["rev-parse", "--verify", "HEAD"], {
        codes: [0, 128],
        signal,
      });
      const head = headResult.code === 0 ? headResult.stdout.toString().trim() : null;
      const commit = await this.git.text(
        cwd,
        ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", "AgentDeck " + label],
        { signal },
      );
      if (digest(realIndex) !== indexHash)
        throw new HubError(
          "GIT_INDEX_CHANGED",
          "The Git staging area changed during snapshot creation. Retry after it settles.",
        );
      return { tree, commit, head, indexHash };
    } finally {
      rmSync(index, { force: true });
      rmSync(index + ".lock", { force: true });
    }
  }
  async prepare(id: string, signal: AbortSignal) {
    let record = this.require(id);
    if (record.status === "ready") {
      await this.registered(record);
      return record;
    }
    if (record.status !== "planned")
      throw new HubError(
        "WORKTREE_NOT_READY",
        "Inspect or remove the interrupted workspace before opening a new session.",
      );
    this.save({ ...record, status: "preparing" });
    try {
      await this.source(record);
      signal.throwIfAborted();
      const base = await this.snapshot(record, record.sourceRoot, "initial snapshot", signal);
      // Persist the base before Git registers the directory so interrupted setup is inspectable.
      record = this.save({ ...record, status: "preparing", base });
      await this.git.run(record.sourceRoot, ["update-ref", `refs/agentdeck/${id}/base`, base.commit], {
        signal,
      });
      await this.git.run(
        record.sourceRoot,
        ["worktree", "add", "--detach", "--lock", "--reason", "AgentDeck:" + id, record.path, base.commit],
        { signal },
      );
      signal.throwIfAborted();
      await this.registered(record);
      if (!existsSync(record.cwd))
        throw new HubError(
          "WORKTREE_DIRECTORY_MISSING",
          "The selected project subdirectory is not present in the Git snapshot.",
        );
      return this.save({ ...record, status: "ready", error: null });
    } catch (error) {
      this.save({
        ...record,
        status: "error",
        error: redactText(error instanceof Error ? error.message : String(error)),
      });
      throw error;
    }
  }
  private parseMerge(text: string, code: number) {
    const tokens = text.split("\0"),
      tree = tokens.shift()!;
    if (!oid.test(tree))
      throw new HubError(
        "GIT_MERGE_FORMAT",
        "Git did not return a merge result. Install a Git version supporting merge-tree --write-tree --merge-base.",
      );
    const conflicts = new Map<string, Conflict>();
    const messages: string[] = [];
    if (code === 1) {
      let token: string | undefined;
      while ((token = tokens.shift())) {
        const match = /^(\d+) ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(token);
        if (!match) throw new HubError("GIT_MERGE_FORMAT", "Git returned an unrecognized conflict entry.");
        const path = match[4]!;
        const conflict = conflicts.get(path) ?? { path, resolved: false, types: [], stages: [] };
        conflict.stages.push({ mode: match[1]!, oid: match[2]!, stage: Number(match[3]) });
        conflicts.set(path, conflict);
      }
      while (tokens.length && tokens[0]) {
        const count = Number(tokens.shift());
        if (!Number.isInteger(count) || count < 0 || count > 10000)
          throw new HubError("GIT_MERGE_FORMAT", "Git returned an invalid conflict message.");
        const paths = tokens.splice(0, count),
          type = tokens.shift() ?? "",
          message = tokens.shift() ?? "";
        messages.push(redactText(message));
        if (!type.startsWith("CONFLICT")) continue;
        for (const path of paths) {
          const conflict = conflicts.get(path) ?? { path, resolved: false, types: [], stages: [] };
          conflict.types.push(type);
          conflicts.set(path, conflict);
        }
      }
      if (!conflicts.size)
        throw new HubError(
          "GIT_CONFLICT_UNREPRESENTED",
          "Git reported a structural conflict that requires resolving directly in a worktree.",
        );
    }
    return { tree, conflicts: [...conflicts.values()], messages };
  }
  async preview(id: string): Promise<ReviewView> {
    const record = this.require(id);
    if (record.status !== "ready" || !record.base)
      throw new HubError("WORKTREE_NOT_READY", "The workspace is not ready for review.");
    await this.registered(record);
    const source = await this.snapshot(record, record.sourceRoot, "source review"),
      agent = await this.snapshot(record, record.path, "agent review");
    const merged = await this.git.run(
      record.sourceRoot,
      ["merge-tree", "--write-tree", "-z", "--merge-base=" + record.base.tree, source.tree, agent.tree],
      { codes: [0, 1] },
    );
    const parsed = this.parseMerge(merged.stdout.toString("utf8"), merged.code),
      reviewId = randomUUID();
    const review: WorktreeReview = {
      id: reviewId,
      worktreeId: id,
      revision: 1,
      status: parsed.conflicts.length ? "conflicts" : "ready",
      baseTree: record.base.tree,
      source,
      agent,
      mergedTree: parsed.tree,
      conflicts: parsed.conflicts,
      messages: parsed.messages,
      createdAt: now(),
      appliedAt: null,
    };
    const commit = await this.git.text(record.sourceRoot, [
      "commit-tree",
      parsed.tree,
      "-p",
      source.commit,
      "-p",
      agent.commit,
      "-m",
      "AgentDeck merge preview",
    ]);
    await this.git.run(record.sourceRoot, ["update-ref", `refs/agentdeck/${id}/reviews/${reviewId}`, commit]);
    this.store.transaction(() => {
      if (record.lastReviewId) {
        const previous = this.review(record.lastReviewId);
        if (["ready", "conflicts"].includes(previous.status))
          this.saveReview({ ...previous, status: "superseded", revision: previous.revision + 1 });
      }
      this.saveReview(review);
      this.save({ ...record, lastReviewId: reviewId });
    });
    return this.view(reviewId);
  }
  async changes(id: string): Promise<WorktreeChanges> {
    const record = this.require(id);
    if (record.status !== "ready" || !record.base)
      throw new HubError("WORKTREE_NOT_READY", "The workspace is still being prepared.");
    await this.registered(record);
    const snapshot = await this.snapshot(record, record.path, "live diff", undefined, false);
    const paths = (
      await this.git.run(record.sourceRoot, [
        "diff",
        "--name-status",
        "--no-renames",
        "-z",
        record.base.tree,
        snapshot.tree,
      ])
    ).stdout
      .toString("utf8")
      .split("\0");
    const files: ReviewFile[] = [];
    for (let i = 0; paths[i] && paths[i + 1]; i += 2)
      files.push({ path: paths[i + 1]!, status: paths[i]!, conflict: false, resolved: true });
    const diff = await this.git.run(
      record.sourceRoot,
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        record.base.tree,
        snapshot.tree,
        "--",
      ],
      { limit: 200000, truncate: true },
    );
    return {
      worktree: this.summary(record),
      files,
      diff: redactText(diff.stdout.toString("utf8")),
      diffTruncated: diff.truncated,
      capturedAt: now(),
    };
  }
  async view(id: string): Promise<ReviewView> {
    const review = this.review(id),
      record = this.require(review.worktreeId);
    await this.source(record);
    const changed = await this.git.run(record.sourceRoot, [
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      review.source.tree,
      review.mergedTree,
    ]);
    const workerChanged = await this.git.run(record.sourceRoot, [
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      review.baseTree,
      review.agent.tree,
    ]);
    const files = new Map<string, ReviewFile>();
    for (const output of [workerChanged, changed]) {
      const tokens = output.stdout.toString("utf8").split("\0");
      for (let i = 0; tokens[i] && tokens[i + 1]; i += 2)
        files.set(tokens[i + 1]!, {
          path: tokens[i + 1]!,
          status: tokens[i]!,
          conflict: false,
          resolved: true,
        });
    }
    for (const conflict of review.conflicts)
      files.set(conflict.path, {
        path: conflict.path,
        status: "U",
        conflict: true,
        resolved: conflict.resolved,
      });
    const diff = await this.git.run(
      record.sourceRoot,
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        review.source.tree,
        review.mergedTree,
        "--",
      ],
      { limit: 200000, truncate: true },
    );
    return {
      ...review,
      worktree: this.summary(record),
      files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
      diff: redactText(diff.stdout.toString("utf8")),
      diffTruncated: diff.truncated,
    };
  }
  private checkPath(path: string) {
    if (
      !path ||
      path.includes("\0") ||
      path.includes("\\") ||
      path.startsWith("/") ||
      path
        .split("/")
        .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git") ||
      (process.platform === "win32" && /[:<>|"?*]/.test(path))
    )
      throw new HubError("INVALID_REVIEW_PATH", "Select a repository-relative file path.");
  }
  private async entry(cwd: string, tree: string, path: string) {
    this.checkPath(path);
    const tokens = (await this.git.run(cwd, ["ls-tree", "-z", tree, "--", path])).stdout
      .toString("utf8")
      .split("\0");
    const line = tokens.find((token) => token.slice(token.indexOf("\t") + 1) === path);
    if (!line) return null;
    const match = /^(\d+) (blob|commit|tree) ([0-9a-f]+)\t/.exec(line);
    if (!match || match[2] === "tree") return null;
    return { mode: match[1]!, oid: match[3]!, type: match[2]! };
  }
  async content(id: string, path: string, side: ReviewSide): Promise<ReviewContent> {
    const review = this.review(id),
      record = this.require(review.worktreeId);
    await this.source(record);
    const tree =
      side === "base"
        ? review.baseTree
        : side === "source"
          ? review.source.tree
          : side === "agent"
            ? review.agent.tree
            : review.mergedTree;
    const entry = await this.entry(record.sourceRoot, tree, path);
    if (!entry)
      return {
        path,
        mode: null,
        text: "",
        size: 0,
        binary: false,
        editable: true,
        redacted: false,
        truncated: false,
        absent: true,
      };
    const size = Number(await this.git.text(record.sourceRoot, ["cat-file", "-s", entry.oid]));
    if (size > 512000 || entry.type !== "blob")
      return {
        path,
        mode: entry.mode,
        text: "",
        size,
        binary: true,
        editable: false,
        redacted: false,
        truncated: size > 512000,
        absent: false,
      };
    const bytes = (await this.git.run(record.sourceRoot, ["cat-file", "blob", entry.oid], { limit: 512000 }))
      .stdout;
    let binary = bytes.subarray(0, 8000).includes(0),
      text = "";
    try {
      if (!binary) text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      binary = true;
    }
    const safe = redactText(text),
      redacted = safe !== text;
    return {
      path,
      mode: entry.mode,
      text: safe,
      size,
      binary,
      editable: !binary && !redacted && ["100644", "100755"].includes(entry.mode),
      redacted,
      truncated: false,
      absent: false,
    };
  }
  async resolve(input: ConflictResolution) {
    const { record, review } = this.currentReview(input.reviewId, input.revision);
    await this.registered(record);
    this.checkPath(input.path);
    const conflict = review.conflicts.find((conflict) => conflict.path === input.path);
    if (!conflict)
      throw new HubError("CONFLICT_NOT_FOUND", "This file has no conflict in the current review.");
    const index = join(this.container(record), "resolve-" + randomUUID() + ".index"),
      env = { GIT_INDEX_FILE: index };
    try {
      await this.git.run(record.sourceRoot, ["read-tree", review.mergedTree], { env });
      let entry = null as { mode: string; oid: string } | null;
      if (input.choice === "text") {
        const content = await this.content(review.id, input.path, "result");
        if (!content.editable || input.text === undefined || Buffer.byteLength(input.text) > 512000)
          throw new HubError(
            "CONFLICT_TEXT_UNAVAILABLE",
            "This file cannot be resolved using the text editor. Choose an existing version instead.",
          );
        const hash = await this.git.text(
          record.sourceRoot,
          ["hash-object", "-w", "--path=" + input.path, "--stdin"],
          { input: input.text, env },
        );
        entry = { mode: content.mode ?? "100644", oid: hash };
      } else if (input.choice !== "delete") {
        const tree =
          input.choice === "source"
            ? review.source.tree
            : input.choice === "agent"
              ? review.agent.tree
              : review.mergedTree;
        entry = await this.entry(record.sourceRoot, tree, input.path);
      }
      if (entry)
        await this.git.run(
          record.sourceRoot,
          ["update-index", "--add", "--cacheinfo", entry.mode, entry.oid, input.path],
          { env },
        );
      else
        await this.git.run(record.sourceRoot, ["update-index", "--force-remove", "--", input.path], { env });
      const tree = await this.git.text(record.sourceRoot, ["write-tree"], { env });
      const commit = await this.git.text(record.sourceRoot, [
        "commit-tree",
        tree,
        "-p",
        review.source.commit,
        "-p",
        review.agent.commit,
        "-m",
        "AgentDeck resolved preview",
      ]);
      await this.git.run(record.sourceRoot, [
        "update-ref",
        `refs/agentdeck/${record.id}/reviews/${review.id}`,
        commit,
      ]);
      conflict.resolved = true;
      review.mergedTree = tree;
      review.revision++;
      review.status = review.conflicts.every((conflict) => conflict.resolved) ? "ready" : "conflicts";
      this.saveReview(review);
      return this.view(review.id);
    } finally {
      rmSync(index, { force: true });
      rmSync(index + ".lock", { force: true });
    }
  }
  async apply(id: string, revision: number, guard: () => void = () => {}) {
    const { record, review } = this.currentReview(id, revision);
    if (review.status !== "ready" || review.conflicts.some((conflict) => !conflict.resolved))
      throw new HubError("UNRESOLVED_CONFLICTS", "Resolve every conflict before merging.");
    await this.registered(record);
    guard();
    const source = await this.snapshot(record, record.sourceRoot, "merge source check"),
      agent = await this.snapshot(record, record.path, "merge worker check");
    if (!identical(review.source, source) || !identical(review.agent, agent))
      throw new HubError(
        "REVIEW_STALE",
        "Files or Git staging changed after this preview. Create a new preview before merging.",
      );
    const raw = (
      await this.git.run(record.sourceRoot, [
        "diff",
        "--raw",
        "--no-renames",
        "--no-abbrev",
        review.source.tree,
        review.mergedTree,
      ])
    ).stdout.toString("utf8");
    if (/^:(?:160000 \d+|\d+ 160000) /m.test(raw))
      throw new HubError("SUBMODULE_MERGE_UNSUPPORTED", "Merge submodule pointer changes with Git directly.");
    const patch = join(this.container(record), "merge-" + review.id + ".patch");
    writePrivateFile(patch, "");
    try {
      await this.git.run(record.sourceRoot, [
        "diff",
        "--binary",
        "--full-index",
        "--no-ext-diff",
        "--no-textconv",
        "--output=" + patch,
        review.source.tree,
        review.mergedTree,
        "--",
      ]);
      if (review.source.tree !== review.mergedTree)
        await this.git.run(record.sourceRoot, [
          "apply",
          "--check",
          "--binary",
          "--whitespace=nowarn",
          "--",
          patch,
        ]);
      guard();
      this.saveReview({ ...review, status: "applying" });
      if (review.source.tree !== review.mergedTree)
        await this.git.run(record.sourceRoot, ["apply", "--binary", "--whitespace=nowarn", "--", patch]);
      const after = await this.snapshot(record, record.sourceRoot, "merged state check");
      if (
        after.tree !== review.mergedTree ||
        after.head !== review.source.head ||
        after.indexHash !== review.source.indexHash
      )
        throw new HubError(
          "MERGE_STATE_CHANGED",
          "The project changed while the merge was being applied. Inspect the retained files and create a new preview.",
          `Changed: ${[after.tree !== review.mergedTree ? "files" : "", after.head !== review.source.head ? "HEAD" : "", after.indexHash !== review.source.indexHash ? "staging" : ""].filter(Boolean).join(", ")}.`,
        );
      this.store.transaction(() => {
        this.saveReview({ ...review, status: "applied", appliedAt: now(), revision: review.revision + 1 });
        // Only subsequent worker changes should be merged on a later follow-up.
        this.save({ ...record, base: review.agent, error: null });
        this.store.audit("human", "worktree_merge", record.instanceId, {
          worktreeId: record.id,
          reviewId: id,
          revision,
        });
      });
      await this.git.run(record.sourceRoot, [
        "update-ref",
        `refs/agentdeck/${record.id}/base`,
        review.agent.commit,
      ]);
      return this.view(id);
    } catch (error) {
      if (this.review(id).status === "applying")
        this.saveReview({ ...review, status: "interrupted", revision: review.revision + 1 });
      throw error;
    } finally {
      rmSync(patch, { force: true });
    }
  }
  async remove(id: string) {
    const record = this.require(id),
      container = this.container(record);
    if (await this.registered(record, false)) {
      await this.git.run(record.sourceRoot, ["worktree", "unlock", record.path]);
      try {
        await this.git.run(record.sourceRoot, ["worktree", "remove", "--force", record.path]);
      } catch (error) {
        if (existsSync(record.path))
          await this.git.run(record.sourceRoot, [
            "worktree",
            "lock",
            "--reason",
            "AgentDeck:" + id,
            record.path,
          ]);
        throw error;
      }
    } else if (existsSync(record.path))
      throw new HubError(
        "WORKTREE_UNREGISTERED_FILES",
        "Unregistered files remain at this workspace path. Inspect them manually before removal.",
      );
    if (existsSync(container)) {
      // The checked canonical container is app-owned; Git has already removed its workspace.
      if (!inside(this.directory, realpathSync(container)) || dirname(container) !== this.directory)
        throw new HubError("WORKTREE_PATH_INVALID", "Cannot remove an unmanaged directory.");
      rmSync(container, { recursive: true, force: true });
    }
    const prefix = `refs/agentdeck/${record.id}/`;
    const refs = (await this.git.text(record.sourceRoot, ["for-each-ref", "--format=%(refname)", prefix]))
      .split("\n")
      .filter(Boolean);
    if (refs.some((ref) => !ref.startsWith(prefix) || /\s/.test(ref)))
      throw new HubError("WORKTREE_REF_INVALID", "Cannot remove an unrecognized review reference.");
    if (refs.length)
      await this.git.run(record.sourceRoot, ["update-ref", "--stdin"], {
        input: refs.map((ref) => "delete " + ref).join("\n") + "\n",
      });
    this.store.audit("human", "worktree_remove", record.instanceId, { worktreeId: id });
    return this.summary(this.save({ ...record, status: "removed", error: null }));
  }
}
