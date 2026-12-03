import { mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop } from "./support.js";

test("gives the official Desktop the full stage and coordinates approvals and stops in a single panel", async () => {
  const desktop = await launchDesktop(120000);
  const { application, page, admin } = desktop;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const capsule = page.getByRole("button", { name: "协作中心", exact: true });
  const center = page.getByRole("region", { name: "协作中心", exact: true });
  try {
    const viewport = page.getByRole("main", { name: "官方 Desktop 视口" });
    const rectangle = await viewport.boundingBox();
    const screen = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    expect(rectangle).toMatchObject({ x: 64, y: 42 });
    expect(Math.abs(rectangle!.width - (screen.width - 64))).toBeLessThan(1);
    expect(Math.abs(rectangle!.height - (screen.height - 42))).toBeLessThan(1);
    await expect(page.getByRole("textbox")).toHaveCount(0);
    await expect(center).toHaveCount(0);
    await expect(capsule).toHaveText(/协作中心.*0/);
    await page.getByRole("button", { name: "打开 Desktop", exact: true }).click();
    const open = page.getByRole("dialog", { name: "打开 Desktop" });
    await expect(open.getByText("委派目录（可选）")).toBeVisible();
    await open.getByRole("button", { name: /Mock/ }).click();
    await expect(
      page
        .getByRole("navigation", { name: "已打开的 Desktop" })
        .getByRole("button", { name: "Mock", exact: true }),
    ).toBeVisible();
    const master = (await admin("/admin/state")).agents[0];
    await admin("/admin/role", { instanceId: master.instanceId, role: "master" });
    const worker = await admin("/admin/open", {
      agentType: "mock",
      cwd: desktop.directory,
      displayName: "Worker",
    });
    const { tool } = await desktop.connectMaster(master.instanceId);
    const dispatch = (prompt: string, edit = true) =>
      tool("hub_dispatch", { instance_id: worker.instanceId, prompt, edit });
    const approveOnce = await dispatch("APPROVE_THIS_TASK");
    await expect(center).toBeVisible();
    await expect(capsule).toHaveAttribute("data-approval", "true");
    await expect(center.getByRole("tab")).toHaveText(["活动", "共享黑板", "改动", "会话记录"]);
    const card = (id: string) => center.locator('[data-task-id="' + id + '"]');
    await card(approveOnce.task_id).getByRole("button", { name: "批准本次", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await admin("/admin/state")).tasks.find((task: any) => task.task_id === approveOnce.task_id)
            ?.status,
      )
      .toBe("running");
    await card(approveOnce.task_id).getByRole("button", { name: "停止", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await admin("/admin/state")).tasks.find((task: any) => task.task_id === approveOnce.task_id)
            ?.status,
      )
      .toBe("cancelled");
    await page.keyboard.press("Escape");
    await expect(center).toHaveCount(0);
    const deny = await dispatch("DENY_THIS_TASK");
    await expect(center).toBeVisible();
    await card(deny.task_id).getByRole("button", { name: "拒绝", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await admin("/admin/state")).tasks.find((task: any) => task.task_id === deny.task_id)?.status,
      )
      .toBe("cancelled");
    const session = await dispatch("APPROVE_FOR_SESSION");
    await card(session.task_id).getByRole("button", { name: "批准会话", exact: true }).click();
    await expect(card(session.task_id)).toContainText("进行中");
    const read = await dispatch("READ_IN_PARALLEL", false);
    await expect(card(read.task_id)).toBeVisible();
    const panel = await center.boundingBox();
    expect(Math.abs(panel!.x - (screen.width - 12 - 396))).toBeLessThan(1);
    expect(panel?.y).toBe(48);
    expect(Math.abs(panel!.width - 396)).toBeLessThan(1);
    expect(
      await center.evaluate((node) => getComputedStyle(node).getPropertyValue("-webkit-app-region")),
    ).toBe("no-drag");
    expect(await viewport.boundingBox()).toEqual(rectangle);
    expect(application.windows()).toHaveLength(1);
    const output = resolve("_work/verification");
    mkdirSync(output, { recursive: true });
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((theme) => window.agentdeck.settings({ theme }), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.screenshot({ path: join(output, "desktop-center-" + theme + ".png") });
    }
    await center.getByRole("button", { name: "全部停止", exact: true }).click();
    await expect
      .poll(async () =>
        (await admin("/admin/state")).tasks
          .filter((task: any) => [session.task_id, read.task_id].includes(task.task_id))
          .map((task: any) => task.status),
      )
      .toEqual(["cancelled", "cancelled"]);
    await viewport.click({ position: { x: 140, y: 140 } });
    await expect(center).toHaveCount(0);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((theme) => window.agentdeck.settings({ theme }), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.screenshot({ path: join(output, "desktop-stage-" + theme + ".png") });
    }
    await capsule.click();
    await expect(center).toBeVisible();
    await center.getByRole("tab", { name: "会话记录", exact: true }).click();
    await expect(center.getByLabel("筛选 Desktop")).toBeVisible();
    await expect(page.locator(".desktop-viewport textarea")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await desktop.close();
  }
});
