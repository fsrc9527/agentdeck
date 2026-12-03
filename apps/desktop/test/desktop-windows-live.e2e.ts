import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { Win32Windows, type WindowPlacement } from "@agentdeck/win-dock";
import { activateTestHost, usePhysicalWindowCoordinates } from "./windows-support.js";
import { launchDesktop } from "./support.js";

test("automatically hosts installed Desktop windows and restores their original placement on exit", async () => {
  const newApps = process.env.AGENTDECK_INSTALLED_WINDOWS_TEST === "workbuddy-zcode";
  test.skip(
    process.platform !== "win32" || (!newApps && process.env.AGENTDECK_INSTALLED_WINDOWS_TEST !== "1"),
    "Run pnpm test:windows:live on an unlocked Windows desktop with Claude, Antigravity and Qoder CN installed.",
  );
  test.setTimeout(110000);

  const desktop = await launchDesktop(1500, { native: true });
  const { application, page, directory, admin } = desktop;
  const probe = new Win32Windows();
  const apps = newApps
    ? [
        { type: "workbuddy", name: "WorkBuddy" },
        { type: "zcode", name: "ZCode" },
      ]
    : [
        { type: "claude-code", name: "Claude" },
        { type: "antigravity", name: "Antigravity" },
        { type: "qoder-cn", name: "Qoder CN" },
      ];
  const bindings: Array<{ type: string; name: string; instanceId: string; saved: WindowPlacement }> = [];
  const report: Record<string, unknown> = { passed: false, timestamp: new Date().toISOString(), switches: 0 };
  const rail = page.getByRole("navigation", { name: "已打开的 Desktop" });
  const viewport = page.getByRole("main", { name: "官方 Desktop 视口" });
  const output = resolve("_work", "verification");
  let closed = false;
  let restoreDpi: (() => void) | undefined;
  async function closeHost() {
    await desktop.close();
    closed = true;
  }
  const state = () => page.evaluate(() => window.agentdeck.nativeWindows({ action: "state" }));
  function originalPlacement(id: string): WindowPlacement | undefined {
    try {
      const journal = JSON.parse(readFileSync(join(directory, "native-windows.json"), "utf8"));
      return journal.windows.find((snapshot: WindowPlacement) => snapshot.window.id === id);
    } catch {
      return undefined;
    }
  }
  try {
    restoreDpi = usePhysicalWindowCoordinates();
    const host = await application.browserWindow(page);
    const hostId = await activateTestHost(host, probe);
    const originalWindows = new Set(probe.list().map((window) => window.id));
    for (const app of apps) {
      const instance = await admin("/admin/open", {
        agentType: app.type,
        displayName: app.name,
        cwd: directory,
      });
      await expect
        .poll(
          async () => {
            return (await state()).bindings.find((binding) => binding.instanceId === instance.instanceId)
              ?.state;
          },
          { timeout: 33000, message: app.name + " 窗口自动捕捉" },
        )
        .toBe("connected");
      const view = (await state()).bindings.find((binding) => binding.instanceId === instance.instanceId)!;
      expect(["embedded", "docked"], app.name + " · " + (view.message ?? "")).toContain(view.mode);
      const saved = originalPlacement(view.window.id);
      expect(saved).toBeTruthy();
      bindings.push({ ...app, instanceId: view.instanceId, saved: saved! });
      await activateTestHost(host, probe);
    }
    if (!newApps)
      expect(bindings.some((binding) => /[\\/]WindowsApps[\\/]/i.test(binding.saved.window.executable))).toBe(
        true,
      );
    expect(bindings.some((binding) => !/[\\/]WindowsApps[\\/]/i.test(binding.saved.window.executable))).toBe(
      true,
    );
    report.apps = bindings.map((binding) => ({
      type: binding.type,
      executable: binding.saved.window.executable,
      processId: binding.saved.window.processId,
      capturedExisting: originalWindows.has(binding.saved.window.id),
    }));

    const target = await viewport.boundingBox();
    const expected = await application.evaluate(({ BrowserWindow, screen }, rectangle) => {
      const window = BrowserWindow.getAllWindows()[0];
      const content = window.getContentBounds();
      return screen.dipToScreenRect(window, {
        x: Math.round(content.x + rectangle!.x),
        y: Math.round(content.y + rectangle!.y),
        width: Math.round(rectangle!.width),
        height: Math.round(rectangle!.height),
      });
    }, target);
    async function aligned(index: number) {
      await expect
        .poll(
          async () => {
            const actual = await state();
            for (const record of bindings) {
              const current = actual.bindings.find(
                (binding) => binding.instanceId === record.instanceId && binding.state === "connected",
              );
              if (current && current.window.id !== record.saved.window.id) {
                const saved = originalPlacement(current.window.id);
                if (saved) record.saved = saved;
              }
            }
            const binding = bindings[index].saved.window;
            const frame = probe.frame(binding);
            const delta = frame
              ? Math.max(
                  ...(["x", "y", "width", "height"] as const).map((key) =>
                    Math.abs(frame[key] - expected[key]),
                  ),
                )
              : Infinity;
            return {
              aligned: delta <= 2,
              visible: probe.inspect(binding.id)?.visible,
              inactiveHidden: bindings
                .filter((_, i) => i !== index)
                .every((other) => probe.inspect(other.saved.window.id)?.visible === false),
            };
          },
          { timeout: 17000 },
        )
        .toEqual({ aligned: true, visible: true, inactiveHidden: true });
    }
    const switches = newApps ? [0, 1, 0, 1, 0, 1] : [0, 1, 2, 1, 0, 2];
    for (const [count, index] of switches.entries()) {
      if (probe.foreground() !== hostId) await activateTestHost(host, probe);
      await rail.getByRole("button", { name: bindings[index].name, exact: true }).click();
      await aligned(index);
      expect(probe.foreground()).toBe(hostId);
      report.switches = count + 1;
    }
    await page.getByRole("button", { name: "协作中心", exact: true }).click();
    const center = page.getByRole("region", { name: "协作中心", exact: true });
    await expect(center).toBeVisible();
    await expect
      .poll(() => bindings.every((binding) => probe.inspect(binding.saved.window.id)?.visible === false))
      .toBe(true);
    await center.getByRole("tab", { name: "会话记录", exact: true }).click();
    await page.keyboard.press("Escape");
    await aligned(switches.at(-1)!);
    report.centerSuspendedOverlay = true;
    expect(application.windows()).toHaveLength(1);

    await closeHost();
    await expect.poll(() => probe.inspect(hostId), { timeout: 8000 }).toBeNull();
    await expect
      .poll(
        () =>
          bindings.map(({ saved }) => {
            const actual = probe.inspect(saved.window.id);
            return {
              sameProcess: probe.matches(saved.window),
              x: actual?.bounds.x,
              y: actual?.bounds.y,
              width: actual?.bounds.width,
              height: actual?.bounds.height,
              visible: actual?.visible,
              minimized: actual?.minimized,
            };
          }),
        { timeout: 8000 },
      )
      .toEqual(
        bindings.map(({ saved }) => ({
          sameProcess: true,
          ...saved.window.bounds,
          visible: saved.window.visible,
          minimized: saved.window.minimized,
        })),
      );
    report.restore = bindings.map(({ type, saved }) => ({
      type,
      processId: saved.window.processId,
      original: saved.window.bounds,
      restored: probe.inspect(saved.window.id)?.bounds,
      processSurvived: probe.matches(saved.window),
    }));
    report.passed = true;
  } catch (error) {
    report.error = (error as Error).message;
    throw error;
  } finally {
    try {
      if (!closed) await closeHost();
    } catch (error) {
      report.shutdownError = (error as Error).message;
      if (!report.error) throw error;
    } finally {
      restoreDpi?.();
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(
          output,
          newApps ? "desktop-workbuddy-zcode-windows.json" : "desktop-container-real-windows.json",
        ),
        JSON.stringify(report, null, 2),
      );
    }
  }
});
