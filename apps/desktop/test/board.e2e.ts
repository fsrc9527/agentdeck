import { expect, test } from "@playwright/test";
import { launchDesktop } from "./support.js";

test("keeps human board notes visible before opening Desktops and after closing every instance", async () => {
  const desktop = await launchDesktop();
  const { page, admin } = desktop;
  try {
    await page.getByRole("button", { name: "协作中心", exact: true }).click();
    await page.getByRole("tab", { name: "共享黑板" }).click();
    await page.getByLabel("黑板标题").fill("工作约定");
    await page.getByLabel("黑板内容").fill("先检查现有改动");
    await page.getByRole("button", { name: "发布到黑板" }).click();
    const note = page.locator(".board-note").filter({ hasText: "工作约定" });
    await expect(note).toContainText("我（人工）");
    const opened = await admin("/admin/open", { agentType: "mock", cwd: desktop.directory });
    await admin("/admin/close", { instanceId: opened.instanceId });
    await expect(note).toContainText("先检查现有改动");
    const board = (await admin("/admin/state")).board;
    expect(board[0].author_instance_id).toBe("human");
  } finally {
    await desktop.close();
  }
});
