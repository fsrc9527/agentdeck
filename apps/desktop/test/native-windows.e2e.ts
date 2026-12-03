import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { _electron, expect, test, type ElectronApplication } from "@playwright/test";
import { launchDesktop } from "./support.js";
import { Win32Windows } from "@agentdeck/win-dock";
import {
  activateTestHost,
  interactiveDesktopAvailable,
  usePhysicalWindowCoordinates,
} from "./windows-support.js";

test.skip(process.platform !== "win32", "The native viewport uses Windows top-level HWND APIs.");
test.beforeEach(() => {
  const probe = new Win32Windows(),
    id = probe.foreground(),
    foreground = id === "0" ? null : probe.inspect(id);
  test.skip(
    !interactiveDesktopAvailable() ||
      Boolean(foreground && /(?:^|[\\/])LockApp\.exe$/i.test(foreground.executable)),
    "Windows is locked or the interactive desktop is unavailable; unlock it to verify native viewport focus and placement.",
  );
});
async function fixture(directory: string) {
  const require = createRequire(resolve("apps/desktop/package.json")),
    env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({
    executablePath: require("electron"),
    args: [
      resolve("apps/desktop/test/fixtures/native-window.cjs"),
      "--fixture-profile=" + join(directory, "fixture-profile"),
    ],
    env,
    timeout: 20000,
  });
  await expect.poll(() => app.evaluate(() => Boolean((globalThis as any).nativeWindowFixture))).toBe(true);
  return app;
}
async function windows(app: ElectronApplication) {
  return app.evaluate(() => (globalThis as any).nativeWindowFixture.details());
}

test("embeds two windows for twenty switches, preserves focus, hides overlays and restores their original placement", async ({}, testInfo) => {
  test.setTimeout(90000);
  const desktop = await launchDesktop();
  let external: ElectronApplication | undefined;
  const releaseDpi = usePhysicalWindowCoordinates();
  const probe = new Win32Windows();
  const { application, page, directory, admin } = desktop;
  try {
    external = await fixture(desktop.directory);
    const original = await windows(external),
      host = await application.browserWindow(page);
    const hostId = await activateTestHost(host, probe);
    const first = await admin("/admin/open", {
      agentType: "mock",
      cwd: directory,
      displayName: "外置窗口 A",
    });
    const second = await admin("/admin/open", {
      agentType: "mock",
      cwd: directory,
      displayName: "外置窗口 B",
    });
    const menu = page.getByRole("button", { name: "当前 Desktop 菜单" });
    const rail = page.getByRole("navigation", { name: "已打开的 Desktop" });
    const viewport = page.locator(".desktop-viewport");
    async function select(name: string) {
      await rail.getByRole("button", { name, exact: true }).click();
    }
    async function attach(index: number) {
      await menu.click();
      await page.getByRole("button", { name: "手动选择窗口", exact: true }).click();
      const picker = page.getByRole("dialog", { name: "选择官方窗口" });
      await picker.getByLabel("显示其他应用窗口").check();
      await picker.getByRole("button", { name: new RegExp(original[index].title) }).click();
      await expect(picker).toHaveCount(0);
    }
    await select("外置窗口 A");
    await attach(0);
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.agentdeck.nativeWindows({ action: "state" }))).bindings.length,
      )
      .toBe(1);
    await select("外置窗口 B");
    await attach(1);
    await activateTestHost(host, probe);
    async function aligned(index: number) {
      const target = await viewport.boundingBox();
      expect(target).not.toBeNull();
      const expected = await application.evaluate(({ BrowserWindow, screen }, rectangle) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        const bounds = window.getContentBounds();
        return screen.dipToScreenRect(window, {
          x: Math.round(bounds.x + rectangle!.x),
          y: Math.round(bounds.y + rectangle!.y),
          width: Math.round(rectangle!.width),
          height: Math.round(rectangle!.height),
        });
      }, target);
      await expect
        .poll(async () => {
          const details = await windows(external),
            active = details[index],
            inactive = details[1 - index];
          const client = probe.clientBounds(active.id);
          return {
            visible: active.visible,
            otherHidden: !inactive.visible,
            embedded: active.parent.toString(16) === hostId && Boolean(BigInt(active.style) & 0x40000000n),
            fits: Boolean(
              client &&
                (["x", "y", "width", "height"] as const).every(
                  (key) => Math.abs(client[key] - expected[key]) <= 2,
                ),
            ),
          };
        })
        .toEqual({ visible: true, otherHidden: true, embedded: true, fits: true })
        .catch(async (error) => {
          const probe = new Win32Windows(),
            foreground = probe.foreground();
          console.log(
            JSON.stringify({
              nativeViewportFailure: {
                expected,
                foreground,
                foregroundExecutable: probe.inspect(foreground)?.executable,
                host: await host.evaluate((window) => ({
                  id: window.getNativeWindowHandle().readBigUInt64LE().toString(16),
                  focused: window.isFocused(),
                  bounds: window.getContentBounds(),
                  zoom: window.webContents.getZoomFactor(),
                })),
                bindings: (await page.evaluate(() => window.agentdeck.nativeWindows({ action: "state" })))
                  .bindings,
              },
            }),
          );
          throw error;
        });
    }
    await aligned(1);
    for (let index = 0; index < 20; index++) {
      if (probe.foreground() !== hostId) await activateTestHost(host, probe);
      const target = index % 2;
      await select(target === 0 ? "外置窗口 A" : "外置窗口 B");
      await aligned(target);
      const focused = probe.foreground() === hostId;
      if (!focused) {
        const probe = new Win32Windows(),
          foreground = probe.foreground();
        console.log(
          JSON.stringify({
            nativeFocusFailure: {
              switch: index,
              foreground,
              executable: probe.inspect(foreground)?.executable,
              fixtureWindows: original.map((window: any) => window.id),
            },
          }),
        );
      }
      expect(focused).toBe(true);
    }
    const before = await host.evaluate((window) => window.getBounds());
    await host.evaluate(
      (window, bounds) =>
        window.setBounds({
          x: bounds.x + 10,
          y: bounds.y + 10,
          width: bounds.width - 30,
          height: bounds.height - 30,
        }),
      before,
    );
    await aligned(1);
    await host.evaluate((window) => window.minimize());
    await expect
      .poll(async () => (await windows(external)).every((window: any) => !window.visible))
      .toBe(true);
    await activateTestHost(host, probe);
    await aligned(1);
    const capsule = page.getByRole("button", { name: "协作中心", exact: true });
    const card = await capsule.boundingBox(),
      stage = await viewport.boundingBox();
    expect(card!.y + card!.height).toBeLessThanOrEqual(stage!.y);
    await capsule.click();
    await expect.poll(async () => (await windows(external))[1].visible).toBe(false);
    await page.keyboard.press("Escape");
    await aligned(1);
    await menu.click();
    await expect.poll(async () => (await windows(external))[1].visible).toBe(false);
    await page.keyboard.press("Escape");
    await aligned(1);
    await rail.getByRole("button", { name: "外置窗口 B", exact: true }).click({ button: "right" });
    await expect.poll(async () => (await windows(external))[1].visible).toBe(false);
    await page.keyboard.press("Escape");
    await aligned(1);
    await page.getByTitle("设置", { exact: true }).click();
    await expect.poll(async () => (await windows(external))[1].visible).toBe(false);
    await page.getByTitle("关闭对话框").click();
    await aligned(1);
    await page.getByRole("button", { name: "打开 Desktop", exact: true }).click();
    await expect.poll(async () => (await windows(external))[1].visible).toBe(false);
    await page.keyboard.press("Escape");
    await aligned(1);
    await expect(viewport.getByRole("textbox")).toHaveCount(0);
    const externalPage = external.windows()[1]!;
    await externalPage.getByLabel("中文输入验证").fill("中文输入与组合文本验证");
    await expect(externalPage.getByLabel("中文输入验证")).toHaveValue("中文输入与组合文本验证");
    // The browser text-input check does not claim hardware IME composition acceptance.
    await activateTestHost(host, probe);
    await aligned(1);
    // Capture only our own renderer surfaces; no unrelated desktop contents.
    // Native frame alignment is asserted separately through Win32 above.
    await page.screenshot({ path: testInfo.outputPath("native-container.png") });
    await externalPage.screenshot({ path: testInfo.outputPath("native-fixture.png") });
    await menu.click();
    await page.getByRole("button", { name: "拆分为独立窗口", exact: true }).click();
    await expect.poll(async () => (await windows(external))[1].bounds).toEqual(original[1].bounds);
    expect((await windows(external))[1]).toMatchObject({
      parent: original[1].parent,
      style: original[1].style,
      exStyle: original[1].exStyle,
    });
    await external.evaluate(() => (globalThis as any).nativeWindowFixture.move(1, 730, 180));
    await menu.click();
    await page.getByRole("button", { name: "关闭实例并恢复窗口" }).click();
    await expect.poll(async () => (await windows(external))[1].bounds.x).toBe(730);
    await select("外置窗口 A");
    await menu.click();
    await page.getByRole("button", { name: "关闭实例并恢复窗口" }).click();
    await expect.poll(async () => (await windows(external))[0].bounds).toEqual(original[0].bounds);
    expect(existsSync(join(directory, "native-windows.json"))).toBe(false);
    await expect(rail.getByRole("button", { name: "外置窗口 A", exact: true })).toHaveCount(0);
  } finally {
    try {
      await desktop.close({ preserveDirectory: true });
    } finally {
      try {
        await external?.close();
      } finally {
        releaseDpi();
        await desktop.close();
      }
    }
  }
});

for (const mode of ["embedded", "docked"] as const) {
  test(
    mode === "embedded"
      ? "records cross-process crash recovery for an embedded fixture"
      : "recovers a docked foreign window and unfinished task after the container is killed",
    async () => {
      test.skip(mode === "embedded" && process.env.AGENTDECK_WINDOW_EMBED_CRASH_PROBE !== "1");
      test.setTimeout(60000);
      const first = await launchDesktop(20000);
      let external: ElectronApplication | undefined;
      let reopened: Awaited<ReturnType<typeof launchDesktop>> | undefined;
      try {
        external = await fixture(first.directory);
        const original = await windows(external),
          agent = await first.admin("/admin/open", { agentType: "mock", cwd: first.directory });
        const native = new Win32Windows();
        const originalSnapshot = native.capture(original[0].id);
        const all = await first.page.evaluate(
          (id) => window.agentdeck.nativeWindows({ action: "list", instanceId: id, all: true }),
          agent.instanceId,
        );
        const candidate = all.windows!.find((window) => window.id === original[0].id)!;
        const { id, processId, startedAt, executable } = candidate;
        await first.page.evaluate(
          ({ instanceId, identity, mode }) =>
            window.agentdeck.nativeWindows({
              action: "attach",
              instanceId,
              window: identity,
              mode,
              allowOther: true,
            }),
          { instanceId: agent.instanceId, identity: { id, processId, startedAt, executable }, mode },
        );
        const host = await first.application.browserWindow(first.page);
        const hostId = await activateTestHost(host, new Win32Windows());
        await expect
          .poll(async () => (await windows(external))[0].frame.width !== original[0].frame.width)
          .toBe(true);
        expect((await windows(external))[0].parent).toBe(
          mode === "embedded" ? Number(BigInt("0x" + hostId)) : 0,
        );
        const task = await first.admin("/admin/send", {
          instance_id: agent.instanceId,
          prompt: "CRASH_RECOVERY_TASK",
        });
        await expect
          .poll(
            async () =>
              (await first.admin("/admin/state")).tasks.find((entry: any) => entry.task_id === task.task_id)
                .status,
          )
          .toBe("running");
        const hubPid = JSON.parse(readFileSync(join(first.directory, "runtime.json"), "utf8")).pid;
        await first.terminate();
        await expect
          .poll(
            () => {
              try {
                globalThis.process.kill(hubPid, 0);
                return true;
              } catch {
                return false;
              }
            },
            { timeout: 7000 },
          )
          .toBe(false);
        reopened = await launchDesktop(20000, { reuseDirectory: first.directory });
        if (mode === "embedded") {
          let processSurvived = true;
          try {
            process.kill(originalSnapshot.window.processId, 0);
          } catch {
            processSurvived = false;
          }
          const hwndSurvived = native.matches(originalSnapshot.window);
          const after = hwndSurvived ? native.inspect(originalSnapshot.window.id) : null;
          const state = await reopened.page.evaluate(() =>
            window.agentdeck.nativeWindows({ action: "state" }),
          );
          const actual = after && native.parent(after.id) === "0" ? native.capture(after.id) : undefined;
          const restored = Boolean(
            actual &&
              actual.style === originalSnapshot.style &&
              actual.exStyle === originalSnapshot.exStyle &&
              JSON.stringify(actual.window.bounds) === JSON.stringify(originalSnapshot.window.bounds) &&
              actual.window.visible === originalSnapshot.window.visible,
          );
          const result = {
            timestamp: new Date().toISOString(),
            parentBeforeTermination: hostId,
            processSurvived,
            hwndSurvived,
            safeToDefault: restored,
            original: originalSnapshot.window.bounds,
            actual: after?.bounds,
            recoveredParent: after && native.parent(after.id),
            beforeStyle: originalSnapshot.style,
            afterStyle: actual?.style,
            recoveryError: state.error,
            journalRetained: existsSync(join(first.directory, "native-windows.json")),
          };
          const output = resolve("_work/verification");
          mkdirSync(output, { recursive: true });
          writeFileSync(join(output, "embedding-crash-probe.json"), JSON.stringify(result, null, 2) + "\n");
          console.log(JSON.stringify({ embeddedCrashProbe: result }));
          return;
        }
        await expect
          .poll(async () => (await windows(external))[0].bounds)
          .toEqual(original[0].bounds)
          .catch(async (error) => {
            const state = await reopened!.page.evaluate(() =>
              window.agentdeck.nativeWindows({ action: "state" }),
            );
            console.log(
              JSON.stringify({
                nativeRecoveryFailure: {
                  mode,
                  original: original[0],
                  actual: (await windows(external))[0],
                  error: state.error,
                  journalRetained: existsSync(join(first.directory, "native-windows.json")),
                },
              }),
            );
            throw error;
          });
        await expect.poll(async () => (await windows(external))[0].visible).toBe(true);
        expect(existsSync(join(first.directory, "native-windows.json"))).toBe(false);
        expect((await windows(external))[0]).toMatchObject({
          id: original[0].id,
          parent: original[0].parent,
          style: original[0].style,
          exStyle: original[0].exStyle,
        });
        await reopened.admin("/admin/open", {
          instanceId: agent.instanceId,
          agentType: "mock",
          cwd: first.directory,
        });
        expect(
          (await reopened.admin("/admin/state")).tasks.find((entry: any) => entry.task_id === task.task_id)
            .status,
        ).toBe("disconnected");
      } finally {
        try {
          await reopened?.close();
          await external?.close();
        } finally {
          await first.close();
        }
      }
    },
  );
}
