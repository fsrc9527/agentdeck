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
      writeFileSync(join(directory, "desktop.json"), JSON.stringify({ alwaysOnTop: false, theme: "light" })),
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
    const brand = page.locator(".brand img");
    await expect(brand).toBeVisible();
    await expect(brand).toHaveAttribute("width", "25");
    await expect(brand).toHaveAttribute("height", "25");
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
    await page.getByRole("button", { name: "添加 Desktop", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "添加 Desktop", exact: true });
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
    await page.screenshot({ path: join(output, "floating-desktop-picker-light.png") });
    await dialog.getByRole("button", { name: "关闭弹窗" }).click();
    for (const app of apps)
      await admin("/admin/open", {
        agentType: app.agentType,
        displayName: app.name,
        cwd: directory,
        role: "worker",
      });
    const members = page.getByRole("region", { name: "协作成员" });
    await expect(members.locator("img.desktop-logo")).toHaveCount(8);
    await page.getByLabel("Codex 角色").selectOption("master");
    await expect(members.locator('.member-row[data-role="master"] img[data-agent="codex"]')).toBeVisible();
    await expect(members.locator('.member-row[data-role="worker"]')).toHaveCount(7);
    await page.screenshot({ path: join(output, "floating-v021-expanded-light.png"), omitBackground: true });
    await page.getByRole("button", { name: "收起浮窗" }).click();
    await expect(page.getByRole("button", { name: "展开浮窗" })).toBeVisible();
    await page.screenshot({ path: join(output, "floating-v021-collapsed-light.png"), omitBackground: true });
    await page.evaluate(() => window.agentdeck.settings({ theme: "dark" }));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: join(output, "floating-v021-collapsed-dark.png"), omitBackground: true });
    await page.getByRole("button", { name: "展开浮窗" }).click();
    await expect(members).toBeVisible();
    await page.screenshot({ path: join(output, "floating-v021-expanded-dark.png"), omitBackground: true });
    writeFileSync(
      join(output, "floating-v021-desktop-logos.json"),
      JSON.stringify(
        {
          passed: true,
          timestamp: new Date().toISOString(),
          brandInBothThemes: true,
          members: 8,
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
