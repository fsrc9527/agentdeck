import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { nativeSetupTargets } from "@agentdeck/protocol";
import { isDesktopIconUrl } from "../src/preload/desktop-icon.js";
import type { DesktopIconEvidence } from "../src/main/desktop-icons.js";
import { launchDesktop } from "./support.js";

test("shows the AgentDeck brand and eight installed Desktop logos in both themes", async () => {
  test.skip(
    process.platform !== "win32" || process.env.AGENTDECK_NATIVE_ICONS_TEST !== "1",
    "Run pnpm test:apps:live on Windows with the eight Desktops installed.",
  );
  const desktop = await launchDesktop(100, {
    native: true,
    isolateNativeConfig: true,
    prepare: (directory) =>
      writeFileSync(
        join(directory, "desktop.json"),
        JSON.stringify({ autoLaunchDesktop: false, theme: "light" }),
      ),
  });
  const { application, page, directory, admin } = desktop;
  const evidence = new Map<string, DesktopIconEvidence>();
  let remaining = "";
  application.process().stdout?.on("data", (data) => {
    const lines = (remaining + String(data)).split("\n");
    remaining = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const { type, agentType, ...icon } = JSON.parse(line);
        if (type === "desktop-icon") evidence.set(agentType, icon);
      } catch {
        /* The desktop can also emit non-JSON diagnostics. */
      }
    }
  });
  const output = resolve("_work", "verification");
  mkdirSync(output, { recursive: true });
  try {
    const brand = page.locator(".brand-mark");
    await expect(brand).toBeVisible();
    await expect(brand).toHaveAttribute("width", "18");
    await expect(brand).toHaveAttribute("height", "18");
    await expect
      .poll(() =>
        brand.evaluate((node) => {
          const image = node as HTMLImageElement;
          return (
            image.naturalWidth > 0 &&
            image.src === document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href
          );
        }),
      )
      .toBe(true);
    await page.getByRole("button", { name: "打开 Desktop", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "打开 Desktop", exact: true });
    await expect(dialog.locator("img.desktop-logo")).toHaveCount(8, { timeout: 34000 });
    const apps = await page.evaluate(() => window.agentdeck.installations());
    expect(apps.map((app) => app.agentType)).toEqual([...nativeSetupTargets]);
    expect(apps.every((app) => app.installed && isDesktopIconUrl(app.icon))).toBe(true);
    expect(new Set(apps.map((app) => app.icon)).size).toBe(8);
    await expect.poll(() => evidence.size).toBe(8);
    const shapes = await dialog.locator("img.desktop-logo").evaluateAll((images) =>
      images.map((node) => {
        const image = node as HTMLImageElement;
        return [image.naturalWidth, image.naturalHeight, getComputedStyle(image).objectFit];
      }),
    );
    expect(
      shapes.every(([width, height, fit]) => Number(width) > 0 && Number(height) > 0 && fit === "contain"),
    ).toBe(true);
    await page.screenshot({ path: join(output, "desktop-logos-open-light.png") });
    await dialog.getByRole("button", { name: "关闭对话框" }).click();
    for (const app of apps)
      await admin("/admin/open", { agentType: app.agentType, displayName: app.name, cwd: directory });
    const rail = page.getByRole("navigation", { name: "已打开的 Desktop" });
    await expect(rail.locator("img.desktop-logo")).toHaveCount(8);
    for (const slot of [1, 2, 3, 4, 5, 6, 7, 8]) {
      await page.keyboard.press("Control+" + slot);
      await expect(rail.getByRole("button", { name: apps[slot - 1]?.name, exact: true })).toHaveAttribute(
        "aria-current",
        "page",
      );
    }
    await page.getByLabel("协作角色").selectOption("master");
    await expect(rail.locator('button[aria-current] svg[aria-label="Master"]')).toBeVisible();
    await expect(
      page.getByRole("button", { name: "当前 Desktop 菜单" }).locator('img[width="16"]'),
    ).toBeVisible();
    await page.getByRole("button", { name: "协作中心", exact: true }).click();
    await expect(page.locator('.team-list img[width="18"]')).toHaveCount(8);
    await page.screenshot({ path: join(output, "app-brand-light.png") });
    await page.evaluate(() => window.agentdeck.settings({ theme: "dark" }));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: join(output, "app-brand-dark.png") });
    writeFileSync(
      join(output, "desktop-logos.json"),
      JSON.stringify(
        {
          passed: true,
          timestamp: new Date().toISOString(),
          brandInBothThemes: true,
          verifiedShortcutCount: 8,
          apps: apps.map((app) => ({
            agentType: app.agentType,
            installed: app.installed,
            ...evidence.get(app.agentType),
          })),
        },
        null,
        2,
      ),
    );
  } finally {
    await desktop.close();
  }
});
