import { dirname, join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { Store } from "@agentdeck/hub-daemon/store";
import { launchDesktop } from "./support.js";

test("reads long bodies, complete tool lists and raw outputs without losing expanded history on refresh", async () => {
  let lastTurn = "";
  const desktop = await launchDesktop(100, {
    prepare(directory) {
      const store = new Store(join(directory, "hub.sqlite"));
      try {
        store.run(
          `INSERT INTO agent_instances(instance_id,agent_type,display_name,is_open,hub_role,workspace_cwd,auth_token_hash,updated_at,sort_order)
        VALUES('mock:long-history','mock','Mock History',0,'off',?,'offline-fixture',?,0)`,
          directory,
          new Date().toISOString(),
        );
        const session = store.createSession(
          "mock:long-history",
          "Long history",
          directory,
          "manual",
          null,
          false,
        );
        for (let round = 0; round < 45; round++) {
          store.addTurn(session.sessionId, "user", `QUESTION-${round}`, "human");
          lastTurn = store.addTurn(
            session.sessionId,
            "assistant",
            "内容🙂\n".repeat(2000) + `BODY-END-${round}`,
            "human",
          );
          store.updateTurn(lastTurn, "内容🙂\n".repeat(2000) + `BODY-END-${round}`, "succeeded");
        }
        for (let index = 0; index < 45; index++)
          store.putStep(lastTurn, {
            stepId: `desktop-long-${index}`,
            toolName: `VisibleTool-${index}`,
            kind: "read",
            status: index ? "ok" : "error",
            error: index ? undefined : "diagnostic line\n".repeat(6000) + "ERROR-END",
            outputFull: "public output line\n".repeat(index ? 1 : 6000) + `OUTPUT-END-${index}`,
          });
        store.run(
          "UPDATE agent_instances SET active_session_id=? WHERE instance_id='mock:long-history'",
          session.sessionId,
        );
      } finally {
        store.close();
      }
    },
  });
  const { page, admin } = desktop;
  try {
    await admin("/admin/open", {
      instanceId: "mock:long-history",
      agentType: "mock",
      cwd: desktop.directory,
    });
    await page.getByRole("button", { name: "协作中心", exact: true }).click();
    await page.getByRole("tab", { name: "会话记录" }).click();
    await page
      .locator(".history-list")
      .getByRole("button", { name: /Long history/ })
      .click();
    const last = page.locator(`[data-turn-id="${lastTurn}"]`);
    await expect(last).toBeVisible();
    await expect(last).not.toContainText("BODY-END-44");
    await last.getByRole("button", { name: "加载后续正文" }).click();
    await expect(last).toContainText("BODY-END-44");
    for (
      let attempt = 0;
      attempt < 3 && (await last.getByRole("button", { name: /加载更多工具步骤/ }).count());
      attempt++
    )
      await last.getByRole("button", { name: /加载更多工具步骤/ }).click();
    await expect(last.locator(".tool-step")).toHaveCount(45);
    const tool = last.locator(".tool-step").first();
    await tool.locator("summary").click();
    for (
      let attempt = 0;
      attempt < 4 && !(await tool.locator("pre").textContent())?.includes("OUTPUT-END-0");
      attempt++
    ) {
      await tool.getByRole("button", { name: "加载后续输出" }).click();
    }
    await expect(tool.locator("pre")).toContainText("OUTPUT-END-0");
    await tool.getByRole("button", { name: "错误详情", exact: true }).click();
    for (
      let attempt = 0;
      attempt < 4 && !(await tool.locator("pre").textContent())?.includes("ERROR-END");
      attempt++
    )
      await tool.getByRole("button", { name: "加载后续输出" }).click();
    await expect(tool.locator("pre")).toContainText("ERROR-END");
    await page.getByRole("button", { name: "加载更早的对话" }).click();
    await expect(page.locator(".read-only-transcript .turn")).toHaveCount(24);
    await admin("/admin/board", {
      channel: "fixture",
      key: "refresh",
      title: "Refresh",
      content: "Refresh another panel",
    });
    await expect(last).toContainText("BODY-END-44");
    await expect(last.locator(".tool-step")).toHaveCount(45);
    await expect(tool.locator("pre")).toContainText("ERROR-END");
    await expect(page.locator(".read-only-transcript .turn")).toHaveCount(24);
    await tool.locator("summary").scrollIntoViewIfNeeded();
    const screenshot = resolve("_work/verification/desktop-record-pagination.png");
    mkdirSync(dirname(screenshot), { recursive: true });
    await page.screenshot({ path: screenshot });
  } finally {
    await desktop.close();
  }
});
