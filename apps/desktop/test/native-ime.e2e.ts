import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { _electron, expect, test, type ElectronApplication } from "@playwright/test";
import { launchDesktop } from "./support.js";
import { manualImeAccepted } from "./ime-acceptance.js";

test("accepts trusted manual Chinese IME composition inside an embedded native viewport", async ({}, testInfo) => {
  test.skip(
    process.platform !== "win32" || process.env.AGENTDECK_MANUAL_IME_TEST !== "1",
    "Run pnpm test:ime:manual and type using the Windows Chinese IME.",
  );
  test.setTimeout(300000);
  const desktop = await launchDesktop();
  let external: ElectronApplication | undefined;
  const report: Record<string, any> = {
    timestamp: new Date().toISOString(),
    modelRequests: 0,
    passed: false,
  };
  try {
    const require = createRequire(resolve("apps/desktop/package.json")),
      env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    external = await _electron.launch({
      executablePath: require("electron"),
      args: [
        resolve("apps/desktop/test/fixtures/native-window.cjs"),
        "--fixture-profile=" + join(desktop.directory, "ime-profile"),
      ],
      env,
      timeout: 20000,
    });
    await expect
      .poll(() => external!.evaluate(() => Boolean((globalThis as any).nativeWindowFixture)))
      .toBe(true);
    const original = (await external.evaluate(() => (globalThis as any).nativeWindowFixture.details()))[0];
    await external.evaluate(({ BrowserWindow }, targetId) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.getNativeWindowHandle().readBigUInt64LE().toString(16) === targetId) window.showInactive();
        else window.hide();
      }
    }, original.id);
    const pages = await Promise.all(
      external.windows().map(async (page) => ({ page, title: await page.title() })),
    );
    const page = pages.find((candidate) => candidate.title === original.title)!.page;
    await page.evaluate(() => {
      const input = document.querySelector("input")!;
      const events: { type: string; trusted: boolean; value: string }[] = [];
      (window as any).imeAcceptance = events;
      for (const type of ["compositionstart", "compositionupdate", "compositionend"])
        input.addEventListener(type, (event) =>
          events.push({ type, trusted: event.isTrusted, value: input.value }),
        );
      input.placeholder = "请用中文输入法输入：中文协作正常";
      document.querySelector("h2")!.textContent = "中文输入法实测";
      document.querySelector("p")!.textContent = "请手动点击输入框，用拼音或其他中文输入法输入：中文协作正常";
    });
    const host = await desktop.application.browserWindow(desktop.page);
    await desktop.application.evaluate(({ BrowserWindow, screen }) => {
      const main = BrowserWindow.getAllWindows()[0]!;
      const area = screen.getPrimaryDisplay().workArea;
      main.setBounds({ x: area.x + 20, y: area.y + 20, width: area.width - 40, height: area.height - 40 });
    });
    const agent = await desktop.admin("/admin/open", {
      agentType: "mock",
      cwd: desktop.directory,
      displayName: "中文输入法实测",
    });
    await desktop.page
      .getByRole("navigation", { name: "已打开的 Desktop" })
      .getByRole("button", { name: "中文输入法实测", exact: true })
      .click();
    const all = await desktop.page.evaluate(
      (instanceId) => window.agentdeck.nativeWindows({ action: "list", instanceId, all: true }),
      agent.instanceId,
    );
    const candidate = all.windows!.find((window) => window.id === original.id)!;
    expect(candidate).toBeDefined();
    const { id, processId, startedAt, executable } = candidate;
    await desktop.page.evaluate(
      ({ instanceId, identity }) =>
        window.agentdeck.nativeWindows({
          action: "attach",
          instanceId,
          window: identity,
          mode: "embedded",
          allowOther: true,
        }),
      { instanceId: agent.instanceId, identity: { id, processId, startedAt, executable } },
    );
    await host.evaluate((window) => {
      window.show();
      window.focus();
    });
    await expect
      .poll(
        async () =>
          (await external!.evaluate(() => (globalThis as any).nativeWindowFixture.details()))[0].frame
            .width !== original.frame.width,
      )
      .toBe(true);
    console.log(
      JSON.stringify({
        awaitingManualIme: true,
        expected: "中文协作正常",
        instructions:
          "Click the green input area in AgentDeck and use the Windows Chinese IME. Do not paste the text.",
      }),
    );
    await expect
      .poll(
        async () =>
          manualImeAccepted(
            await page.evaluate(() => ({
              value: document.querySelector("input")!.value,
              events: (window as any).imeAcceptance,
            })),
          ),
        { timeout: 240000, intervals: [250] },
      )
      .toBe(true);
    report.compositionEvents = await page.evaluate(() => (window as any).imeAcceptance);
    const after = (await external.evaluate(() => (globalThis as any).nativeWindowFixture.details()))[0];
    expect(after.parent).toBe(
      await host.evaluate((window) => Number(window.getNativeWindowHandle().readBigUInt64LE())),
    );
    report.value = "中文协作正常";
    report.embeddedParentVerified = true;
    report.display = await desktop.application.evaluate(({ screen }) =>
      screen.getAllDisplays().map(({ bounds, scaleFactor }) => ({ bounds, scaleFactor })),
    );
    const output = resolve("_work/verification");
    mkdirSync(output, { recursive: true });
    await page.screenshot({ path: join(output, "native-ime.png") });
    await desktop.admin("/admin/close", { instanceId: agent.instanceId });
    report.passed = true;
  } catch (error) {
    report.error = (error as Error).message;
    throw error;
  } finally {
    const output = resolve("_work/verification");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "native-ime.json"), JSON.stringify(report, null, 2));
    await testInfo.attach("native-ime", { body: JSON.stringify(report), contentType: "application/json" });
    try {
      await external?.close();
    } finally {
      await desktop.close();
    }
  }
});
