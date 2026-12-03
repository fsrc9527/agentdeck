import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Explicit acceptance command: this sends two real OpenCode requests.
const output = resolve("_work/verification");
mkdirSync(output, { recursive: true });
const directory = realpathSync(mkdtempSync(join(output, "worktree-native-"))),
  project = join(directory, "project"),
  data = join(directory, "data"),
  hooks = join(directory, "hooks");
mkdirSync(project);
mkdirSync(hooks);
const git = (...args) =>
  execFileSync("git", ["-c", "core.hooksPath=" + hooks, "-c", "commit.gpgSign=false", ...args], {
    cwd: project,
    windowsHide: true,
    encoding: "utf8",
  }).trim();
git("init", "-b", "main");
git("config", "user.name", "AgentDeck acceptance");
git("config", "user.email", "agentdeck@localhost");
git("config", "core.autocrlf", "false");
writeFileSync(join(project, "note.txt"), "initial\n");
git("add", ".");
git("commit", "-m", "acceptance fixture");
const originalIndex = readFileSync(join(project, ".git", "index")),
  originalHead = git("rev-parse", "HEAD");
const report = {
  timestamp: new Date().toISOString(),
  agent: "opencode",
  directory,
  checks: [],
  passed: false,
};
const child = fork(resolve("packages/hub-daemon/dist/main.mjs"), ["--data-dir", data], {
  execArgv: [],
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});
const exited = once(child, "exit");
child.stdout.resume();
child.stderr.resume();
let runtime;
async function admin(action, input) {
  const response = await fetch(runtime.url + "/admin/" + action, {
    method: input === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + runtime.adminToken, "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(65000),
  });
  const result = await response.json();
  assert.ok(response.ok && result.ok !== false, JSON.stringify(result));
  return result;
}
async function wait(taskId) {
  const deadline = Date.now() + 160000;
  while (Date.now() < deadline) {
    const task = (await admin("state")).tasks.find((task) => task.task_id === taskId);
    if (["succeeded", "failed", "cancelled", "timed_out", "disconnected"].includes(task.status)) {
      assert.equal(task.status, "succeeded", task.error);
      return task;
    }
    await delay(300);
  }
  throw new Error("The native task did not complete within the acceptance deadline.");
}
try {
  const deadline = Date.now() + 20000;
  while (!existsSync(join(data, "runtime.json")) && Date.now() < deadline) {
    assert.equal(child.exitCode, null);
    await delay(100);
  }
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  const worker = await admin("open", { agentType: "opencode", cwd: project });
  const catalog = await admin("capabilities", { instanceId: worker.instanceId });
  const model =
    catalog.models.find((model) => model.id === "opencode/deepseek-v4.1-flash-free") ??
    catalog.models.find((model) => model.isDefault) ??
    catalog.models[0];
  assert.ok(model);
  report.model = model.id;
  const first = await admin("send", {
    instance_id: worker.instanceId,
    isolation: "git_worktree",
    edit: true,
    model: model.id,
    effort: model.efforts.includes("low") ? "low" : undefined,
    prompt:
      'Create native-worktree.txt in the current project with exactly "NATIVE-ISOLATED-601\\n" (a newline after the marker). Do not change any other file. Use your file edit tool; do not run commands. Reply briefly when done.',
    timeout_seconds: 180,
  });
  assert.equal(first.status, "waiting_approval");
  const before = (await admin("state")).worktrees.find((record) => record.id === first.worktree_id);
  assert.equal(existsSync(before.path), false);
  await admin("approve", { taskId: first.task_id, decision: "session" });
  const completed = await wait(first.task_id);
  const record = (await admin("state")).worktrees.find((record) => record.id === first.worktree_id);
  assert.equal(completed.cwd, record.cwd);
  assert.equal(existsSync(join(project, "native-worktree.txt")), false);
  assert.match(readFileSync(join(record.path, "native-worktree.txt"), "utf8"), /NATIVE-ISOLATED-601/);
  report.checks.push({
    name: "native_approved_isolated_write",
    taskId: first.task_id,
    sessionId: first.target_session_id,
    worktreeId: record.id,
  });
  writeFileSync(join(project, "human.txt"), "independent human change\n");
  let review = await admin("worktree_preview", { worktreeId: record.id });
  assert.equal(review.status, "ready");
  await admin("worktree_merge", { reviewId: review.id, revision: review.revision });
  assert.match(readFileSync(join(project, "native-worktree.txt"), "utf8"), /NATIVE-ISOLATED-601/);
  assert.equal(readFileSync(join(project, "human.txt"), "utf8"), "independent human change\n");
  assert.deepEqual(readFileSync(join(project, ".git", "index")), originalIndex);
  assert.equal(git("rev-parse", "HEAD"), originalHead);
  report.checks.push({ name: "human_review_merge_preserves_source_index_and_HEAD", reviewId: review.id });
  const next = await admin("send", {
    instance_id: worker.instanceId,
    target: { strategy: "resume_session", session_id: first.target_session_id },
    edit: true,
    prompt:
      'In the same native-worktree.txt append "NATIVE-FOLLOWUP-602\\n" on a new line, retaining its existing marker. Do not change any other file. Use only file tools. Reply briefly.',
    timeout_seconds: 180,
  });
  assert.equal(next.worktree_id, record.id);
  const followed = await wait(next.task_id);
  assert.equal(followed.cwd, record.cwd);
  const isolatedText = readFileSync(join(record.path, "native-worktree.txt"), "utf8");
  assert.match(isolatedText, /NATIVE-ISOLATED-601/);
  assert.match(isolatedText, /NATIVE-FOLLOWUP-602/);
  assert.doesNotMatch(readFileSync(join(project, "native-worktree.txt"), "utf8"), /NATIVE-FOLLOWUP-602/);
  review = await admin("worktree_preview", { worktreeId: record.id });
  await admin("worktree_merge", { reviewId: review.id, revision: review.revision });
  assert.match(readFileSync(join(project, "native-worktree.txt"), "utf8"), /NATIVE-FOLLOWUP-602/);
  assert.deepEqual(readFileSync(join(project, ".git", "index")), originalIndex);
  report.checks.push({
    name: "native_same_session_follow_up_and_second_merge",
    taskId: next.task_id,
    sessionId: next.target_session_id,
  });
  report.passed = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  if (child.connected) child.send("shutdown");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 5000);
  await exited;
  clearTimeout(timer);
  const reportFile = join(output, "worktree-native.json");
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, reportFile, error: report.error }));
}
