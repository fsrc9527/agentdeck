import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { expect, test, type JSHandle } from "@playwright/test";
import type { BrowserWindow } from "electron";
import { launchDesktop } from "./support.js";

async function expectRoundedNativeWindow(host: JSHandle<BrowserWindow>) {
  if (process.platform !== "win32") return;
  const bytes = await host.evaluate((window) => window.getNativeWindowHandle().toString("hex"));
  const handle = Buffer.from(bytes, "hex").readBigUInt64LE();
  const require = createRequire(resolve("apps/desktop/package.json"));
  const koffi = require("koffi") as typeof import("koffi");
  const user = koffi.load("user32.dll");
  const gdi = koffi.load("gdi32.dll");
  const getRegion = user.func("int __stdcall GetWindowRgn(uintptr_t window, uintptr_t region)");
  const getClient = user.func("int __stdcall GetClientRect(uintptr_t window, void* bounds)");
  const create = gdi.func("uintptr_t __stdcall CreateRectRgn(int left, int top, int right, int bottom)");
  const inRegion = gdi.func("int __stdcall PtInRegion(uintptr_t region, int x, int y)");
  const free = gdi.func("int __stdcall DeleteObject(uintptr_t object)");
  const region = create(0, 0, 0, 0);
  expect(region).toBeTruthy();
  try {
    await expect.poll(() => getRegion(handle, region)).toBe(3);
    const client = Buffer.alloc(16);
    expect(getClient(handle, client)).toBeTruthy();
    const width = client.readInt32LE(8);
    const height = client.readInt32LE(12);
    expect(inRegion(region, 0, 0)).toBe(0);
    expect(inRegion(region, Math.floor(width / 2), Math.floor(height / 2))).toBeTruthy();
    expect(inRegion(region, width - 3, Math.floor(height / 2))).toBeTruthy();
    expect(inRegion(region, Math.floor(width / 2), height - 3)).toBeTruthy();
  } finally {
    free(region);
  }
}

test("folds the native window, tracks a live task and opens the pending approval", async () => {
  const desktop = await launchDesktop(24000);
  try {
    const { page, admin, application, directory } = desktop;
    const host = await application.browserWindow(page);
    await expect.poll(() => host.evaluate((window) => window.isVisible())).toBe(true);
    const expanded = await host.evaluate((window) => window.getContentBounds());
    await expectRoundedNativeWindow(host);
    const worker = await admin("/admin/open", { agentType: "mock", role: "worker", cwd: directory });
    const collapse = page.getByRole("button", { name: "收起浮窗" });
    await collapse.click();
    const expand = page.getByRole("button", { name: "展开浮窗" });
    await expect(expand).toBeFocused();
    await expect(page.getByRole("region", { name: "协作成员" })).toHaveCount(0);
    const capsule = await host.evaluate((window) => ({
      bounds: window.getContentBounds(),
      pinned: window.isAlwaysOnTop(),
      resizable: window.isResizable(),
    }));
    expect(capsule.bounds.width).toBeGreaterThanOrEqual(251);
    expect(capsule.bounds.width).toBeLessThanOrEqual(257);
    expect(capsule.bounds.height).toBeGreaterThanOrEqual(51);
    expect(capsule.bounds.height).toBeLessThanOrEqual(57);
    expect(
      Math.abs(capsule.bounds.x + capsule.bounds.width - expanded.x - expanded.width),
    ).toBeLessThanOrEqual(2);
    expect(capsule.pinned).toBe(true);
    expect(capsule.resizable).toBe(false);
    expect(application.windows()).toHaveLength(1);
    await expectRoundedNativeWindow(host);
    await expect(page.getByRole("status")).toHaveText("待命");
    await admin("/admin/send", { instance_id: worker.instanceId, prompt: "CAPSULE_RUNNING" });
    await expect(page.getByRole("status")).toHaveText("1 项进行中");
    const waiting = await admin("/admin/send", {
      instance_id: worker.instanceId,
      prompt: "CAPSULE_APPROVAL",
      edit: true,
    });
    expect(waiting.status).toBe("waiting_approval");
    await expect(page.getByRole("status")).toHaveText("1 项待审批");
    await page.evaluate(() => window.agentdeck.settings({ theme: "dark" }));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const output = resolve("_work/verification");
    mkdirSync(output, { recursive: true });
    await page.screenshot({ path: join(output, "floating-v021-approval-strip.png"), omitBackground: true });

    await expand.press("Enter");
    await expect(collapse).toBeFocused();
    await expect(page.getByRole("region", { name: "待审批任务" })).toContainText("CAPSULE_APPROVAL");
    const restored = await host.evaluate((window) => window.getContentBounds());
    expect(Math.abs(restored.width - expanded.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(restored.height - expanded.height)).toBeLessThanOrEqual(2);
    expect(await host.evaluate((window) => window.isResizable())).toBe(true);
    await expectRoundedNativeWindow(host);
  } finally {
    await desktop.close();
  }
});

test("restarts in the collapsed mode and retains a resized expanded panel", async () => {
  const first = await launchDesktop();
  let second: Awaited<ReturnType<typeof launchDesktop>> | undefined;
  try {
    const host = await first.application.browserWindow(first.page);
    await expect.poll(() => host.evaluate((window) => window.isVisible())).toBe(true);
    await host.evaluate((window) => {
      const bounds = window.getContentBounds();
      window.setContentBounds({ ...bounds, x: bounds.x - 20, width: 450, height: 555 });
    });
    const expanded = await host.evaluate((window) => window.getContentBounds());
    await first.page.getByRole("button", { name: "收起浮窗" }).click();
    await expect(first.page.getByRole("button", { name: "展开浮窗" })).toBeVisible();
    const collapsed = await host.evaluate((window) => window.getContentBounds());
    await first.close({ preserveDirectory: true });

    second = await launchDesktop(1500, { reuseDirectory: first.directory });
    const expand = second.page.getByRole("button", { name: "展开浮窗" });
    await expect(expand).toBeVisible();
    const reopened = await second.application.browserWindow(second.page);
    await expect.poll(() => reopened.evaluate((window) => window.isVisible())).toBe(true);
    const restored = await reopened.evaluate((window) => window.getContentBounds());
    for (const key of ["x", "y", "width", "height"] as const)
      expect(Math.abs(collapsed[key] - restored[key])).toBeLessThanOrEqual(1);
    await expand.click();
    await expect(second.page.getByRole("region", { name: "协作成员" })).toBeVisible();
    const restoredExpanded = await reopened.evaluate((window) => window.getContentBounds());
    expect(Math.abs(expanded.width - restoredExpanded.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(expanded.height - restoredExpanded.height)).toBeLessThanOrEqual(2);
  } finally {
    try {
      await second?.close();
    } finally {
      await first.close();
    }
  }
});
