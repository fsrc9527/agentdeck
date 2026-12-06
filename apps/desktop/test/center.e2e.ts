import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop } from "./support.js";

test("the floating panel assigns roles, dispatches, continues and stops tasks", async () => {
  const desktop = await launchDesktop(4500);
  const { page, application, admin, directory } = desktop;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const center = page.getByRole("region", { name: "协作中心", exact: true });
  try {
    const host = await application.browserWindow(page);
    const [width, height] = await host.evaluate((window) => window.getSize());
    expect(width).toBeGreaterThanOrEqual(350);
    expect(width).toBeLessThan(460);
    expect(height).toBeLessThan(650);
    expect(await host.evaluate((window) => window.isAlwaysOnTop())).toBe(true);
    const pin = page.getByRole("button", { name: "置顶浮窗", exact: true });
    await pin.click();
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    expect(await host.evaluate((window) => window.isAlwaysOnTop())).toBe(false);
    await pin.click();
    await expect(pin).toHaveAttribute("aria-pressed", "true");
    expect(application.windows()).toHaveLength(1);
    expect(await page.evaluate(() => "nativeWindows" in window.agentdeck)).toBe(false);

    await page.getByRole("button", { name: "添加 Desktop", exact: true }).click();
    const add = page.getByRole("dialog", { name: "添加 Desktop" });
    await expect(add.getByLabel("角色")).toHaveValue("master");
    await add.getByRole("button", { name: /Mock/ }).click();
    const masterRole = page.getByLabel("Mock 角色");
    await expect(masterRole).toHaveValue("master");
    const master = (await admin("/admin/state")).agents[0];
    const worker = await admin("/admin/open", { agentType: "mock", displayName: "Worker", cwd: directory });
    const workerRole = page.getByLabel("Worker 角色");
    await workerRole.selectOption("worker");
    await expect(workerRole).toHaveValue("worker");
    await workerRole.selectOption("master");
    await expect(masterRole).toHaveValue("worker");
    await masterRole.selectOption("master");
    await expect(workerRole).toHaveValue("worker");

    const output = resolve("_work/verification");
    mkdirSync(output, { recursive: true });
    await page.evaluate(() => window.agentdeck.settings({ theme: "light" }));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.screenshot({ path: join(output, "floating-panel-light.png") });

    const workerLink = await desktop.connectMaster(worker.instanceId);
    expect(
      (
        await workerLink.rpc("tools/call", {
          name: "hub_dispatch",
          arguments: { instance_id: master.instanceId, prompt: "WORKER_CANNOT_DISPATCH" },
        })
      ).isError,
    ).toBe(true);

    const { tool } = await desktop.connectMaster(master.instanceId);
    const task = await tool("hub_dispatch", { instance_id: worker.instanceId, prompt: "READ_THE_PROJECT" });
    const taskState = async (id: string) =>
      (await admin("/admin/state")).tasks.find((item: any) => item.task_id === id);
    await expect(page.locator('li[aria-label="Worker"]')).toContainText("执行中");
    await expect
      .poll(async () => (await taskState(task.task_id))?.status, { timeout: 20000 })
      .toBe("succeeded");

    await page.getByRole("button", { name: "协作中心", exact: true }).click();
    await expect(center.getByRole("tab")).toHaveText(["活动", "共享黑板", "改动", "会话记录"]);
    const card = (id: string) => center.locator('[data-task-id="' + id + '"]');
    await card(task.task_id).getByRole("button", { name: "续问", exact: true }).click();
    const compose = page.getByRole("dialog", { name: "派任务" });
    await expect(compose.getByLabel("工作员")).toHaveValue(worker.instanceId);
    await expect(compose.getByLabel("会话")).toHaveValue(task.target_session_id);
    await compose.getByLabel("任务内容").fill("FOLLOW_IN_THE_SAME_SESSION");
    await compose.getByRole("button", { name: "发送", exact: true }).click();
    const follow = center.locator(".task-card").filter({ hasText: "FOLLOW_IN_THE_SAME_SESSION" });
    await expect(follow).toBeVisible();
    const followId = (await follow.getAttribute("data-task-id"))!;
    expect((await taskState(followId)).target_session_id).toBe(task.target_session_id);
    await follow.getByRole("button", { name: "停止", exact: true }).click();
    await expect.poll(async () => (await taskState(followId))?.status).toBe("cancelled");

    await page.keyboard.press("Escape");
    await expect(center).toHaveCount(0);
    const write = await tool("hub_dispatch", {
      instance_id: worker.instanceId,
      prompt: "APPROVAL_REQUIRED",
      edit: true,
    });
    await expect(center.getByRole("region", { name: "待审批任务" })).toBeVisible();
    await page.evaluate(() => window.agentdeck.settings({ theme: "dark" }));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: join(output, "floating-panel-dark-approval.png") });
    await card(write.task_id).getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(async () => (await taskState(write.task_id))?.status).toBe("cancelled");
    expect(errors).toEqual([]);
  } finally {
    await desktop.close();
  }
});
