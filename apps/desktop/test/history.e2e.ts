import { expect, test } from "@playwright/test";
import { launchDesktop } from "./support.js";

test("reads the same delegated conversation after closing and reopening its Desktop", async () => {
  const desktop = await launchDesktop(80);
  try {
    const { page, admin } = desktop;
    const master = await admin("/admin/open", { agentType: "mock", displayName: "Master" });
    const worker = await admin("/admin/open", { agentType: "mock", displayName: "Worker" });
    await admin("/admin/role", { instanceId: master.instanceId, role: "master" });
    const { tool } = await desktop.connectMaster(master.instanceId);
    const first = await tool("hub_dispatch", {
      instance_id: worker.instanceId,
      prompt: "DESKTOP_FIRST",
      wait_mode: "sync",
      effort: "low",
    });
    const second = await tool("hub_control_task", {
      task_id: first.task_id,
      action: "follow_up",
      prompt: "DESKTOP_CONTINUATION",
      effort: "high",
    });
    await tool("hub_wait_tasks", { task_ids: [second.task_id] });
    expect(second.target_session_id).toBe(first.target_session_id);
    await admin("/admin/close", { instanceId: worker.instanceId });
    await admin("/admin/open", { agentType: "mock", instanceId: worker.instanceId });
    await page.getByRole("button", { name: "协作中心", exact: true }).click();
    await page.getByRole("tab", { name: "会话记录" }).click();
    await page.getByLabel("筛选 Desktop").selectOption(worker.instanceId);
    await page.getByLabel("搜索会话").fill("DESKTOP_FIRST");
    await page
      .locator(".history-list")
      .getByRole("button", { name: /DESKTOP_FIRST/ })
      .click();
    await expect(page.locator(".read-only-transcript")).toContainText("DESKTOP_CONTINUATION");
    await expect(page.locator(".read-only-transcript")).toContainText("high");
    await expect(page.locator(".read-only-transcript textarea")).toHaveCount(0);
  } finally {
    await desktop.close();
  }
});
