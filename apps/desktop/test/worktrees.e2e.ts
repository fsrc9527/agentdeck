import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop } from "./support.js";

test("reviews a real Git conflict in the desktop, merges without staging, and follows up in the same isolated session", async ({}, testInfo) => {
  const temporaryRoot = realpathSync(tmpdir()),
    project = mkdtempSync(join(temporaryRoot, "agentdeck-worktree-ui-project-"));
  const hooks = join(project, "empty-hooks");
  mkdirSync(hooks);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=" + hooks, "-c", "commit.gpgSign=false", ...args], {
      cwd: project,
      windowsHide: true,
      encoding: "utf8",
    });
  git("init", "-b", "main");
  git("config", "user.name", "UI Fixture");
  git("config", "user.email", "fixture@localhost");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(project, "file.txt"), "initial\n");
  git("add", ".");
  git("commit", "-m", "fixture");
  const desktop = await launchDesktop(3000),
    { page, admin } = desktop;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const worker = await admin("/admin/open", {
      agentType: "mock",
      cwd: project,
      displayName: "Isolated worker",
    });
    const master = await admin("/admin/open", { agentType: "mock", cwd: project, displayName: "Master" });
    await admin("/admin/role", { instanceId: master.instanceId, role: "master" });
    const { tool } = await desktop.connectMaster(master.instanceId);
    const created = await tool("hub_dispatch", {
      instance_id: worker.instanceId,
      prompt: "ISOLATED_UI_FIRST",
      isolation: "git_worktree",
      edit: true,
    });
    const center = page.getByRole("region", { name: "协作中心" });
    await center.getByRole("button", { name: "批准本次", exact: true }).click();
    await expect
      .poll(async () => (await admin("/admin/state")).tasks[0]?.status, { timeout: 25000 })
      .toBe("succeeded");
    const first = (await admin("/admin/state")).tasks[0],
      record = (await admin("/admin/state")).worktrees[0];
    expect(first.cwd).toBe(record.path);
    writeFileSync(join(record.path, "file.txt"), "agent change\n");
    writeFileSync(join(project, "file.txt"), "human change\n");
    const index = readFileSync(join(project, ".git", "index"));
    await center.getByRole("tab", { name: "改动" }).click();
    await center.locator(".worktree-card").getByRole("button", { name: "审阅改动" }).click();
    const dialog = page.getByRole("dialog", { name: "审阅隔离改动" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("status")).toContainText("1 个冲突", { timeout: 20000 });
    await expect(dialog.getByRole("button", { name: "合并到原项目", exact: true })).toBeDisabled();
    expect(readFileSync(join(project, "file.txt"), "utf8")).toBe("human change\n");
    await dialog
      .getByRole("navigation", { name: "改动文件" })
      .getByRole("button")
      .filter({ hasText: "file.txt" })
      .click();
    await dialog.getByRole("button", { name: "手动编辑", exact: true }).click();
    await dialog.getByLabel("手动合并内容").fill("合并后的结果\n");
    await dialog.getByRole("button", { name: "保存手动结果", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "合并到原项目", exact: true })).toBeEnabled({
      timeout: 20000,
    });
    await dialog.getByRole("button", { name: "合并到原项目", exact: true }).click();
    await expect(dialog.getByRole("status")).toHaveText("已合并到原项目", { timeout: 20000 });
    expect(readFileSync(join(project, "file.txt"), "utf8")).toBe("合并后的结果\n");
    expect(readFileSync(join(project, ".git", "index"))).toEqual(index);
    await page.screenshot({ path: testInfo.outputPath("worktree-merged.png") });
    await dialog.getByRole("button", { name: "关闭改动审阅" }).click();
    await tool("hub_control_task", {
      task_id: created.task_id,
      action: "follow_up",
      prompt: "ISOLATED_UI_RESUME",
    });
    await center.getByRole("button", { name: "批准本次", exact: true }).click();
    await center.getByRole("tab", { name: "改动" }).click();
    await center.locator(".worktree-card").getByRole("button", { name: "实时改动" }).click();
    const liveDialog = page.getByRole("dialog", { name: "实时隔离改动" });
    await expect(liveDialog).toBeVisible();
    await expect(liveDialog.getByRole("button", { name: "合并到原项目", exact: true })).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await admin("/admin/state")).tasks.find((task: any) => task.prompt === "ISOLATED_UI_RESUME")
            ?.status,
        { timeout: 15000 },
      )
      .toBe("succeeded");
    const follow = (await admin("/admin/state")).tasks.find(
      (task: any) => task.prompt === "ISOLATED_UI_RESUME",
    );
    expect(follow.target_session_id).toBe(first.target_session_id);
    expect(follow.cwd).toBe(record.path);
    expect(follow.worktree_id).toBe(record.id);
    await expect(page.getByRole("dialog", { name: "审阅隔离改动" })).toBeVisible();
    await page.getByRole("button", { name: "关闭改动审阅" }).click();
    await center.getByRole("tab", { name: "改动", exact: true }).click();
    await expect(page.locator(".worktree-card")).toHaveCount(1);
    expect(errors).toEqual([]);
  } finally {
    await desktop.close();
    const target = realpathSync(project);
    expect(dirname(target)).toBe(temporaryRoot);
    expect(target).toContain("agentdeck-worktree-ui-project-");
    rmSync(target, { recursive: true, force: true });
  }
});
