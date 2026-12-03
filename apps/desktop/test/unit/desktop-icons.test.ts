import { mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { DesktopIcons } from "../../src/main/desktop-icons.js";
import { desktopIconContent, isDesktopIconUrl } from "../../src/preload/desktop-icon.js";

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAAZ/gP0AAAAASUVORK5CYII=";
function image(width: number, height: number, url = png) {
  return {
    getSize: () => ({ width, height }),
    isEmpty: () => width === 0,
    toDataURL: () => url,
    resize: ({ width: w, height: h }: { width?: number; height?: number }): ReturnType<typeof image> =>
      image(w ?? Math.round((width * h!) / height), h ?? Math.round((height * w!) / width), url),
  };
}
it("chooses the largest valid unplated MSIX PNG and caches one concurrent extraction", async () => {
  const root = realpathSync(tmpdir()),
    directory = mkdtempSync(join(root, "agentdeck-icons-"));
  try {
    const assets = join(directory, "assets");
    mkdirSync(assets);
    for (const name of [
      "Square44x44Logo.targetsize-48_altform-unplated.png",
      "Square44x44Logo.targetsize-256_altform-unplated.png",
      "Square44x44Logo.targetsize-96_altform-unplated.png",
      "Square150x150Logo.scale-200.png",
    ])
      writeFileSync(join(assets, name), "");
    const loadPng = vi.fn((path: string) => (path.includes("256") ? image(256, 100) : image(96, 96)));
    const loadExe = vi.fn(async () => image(32, 32)),
      publish = vi.fn();
    const icons = new DesktopIcons(loadPng, loadExe, publish);
    const paths = { packageDirectory: directory, executablePath: join(directory, "chatgpt.exe") };
    expect(await Promise.all([icons.load("codex", paths), icons.load("codex", paths)])).toEqual([png, png]);
    expect(loadPng.mock.calls.map(([path]) => basename(path))).toEqual([
      "Square44x44Logo.targetsize-256_altform-unplated.png",
      "Square44x44Logo.targetsize-96_altform-unplated.png",
    ]);
    expect(loadExe).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ source: "msix-asset", outputSize: { width: 64, height: 64 } }),
    );
    expect(await icons.load("codex", {})).toBe(png);
    expect(icons.snapshot()).toEqual({ codex: png });
  } finally {
    expect(dirname(realpathSync(directory))).toBe(root);
    rmSync(directory, { recursive: true, force: true });
  }
});

it("retries discovery when a window supplies its executable and falls back to a native PNG", async () => {
  const exe = join(tmpdir(), "ZCode.exe"),
    resource = join(dirname(exe), "resources", "icon_windows.png");
  const loadPng = vi.fn((path: string) => (path === resource ? image(128, 64) : image(0, 0)));
  const loadExe = vi.fn(async () => {
    throw new Error("Missing shell icon");
  });
  const publish = vi.fn(),
    icons = new DesktopIcons(loadPng, loadExe, publish);
  expect(await icons.load("zcode", {})).toBeUndefined();
  expect(loadExe).not.toHaveBeenCalled();
  expect(await icons.load("zcode", { executablePath: exe })).toBe(png);
  expect(loadExe).not.toHaveBeenCalled();
  expect(publish).toHaveBeenCalledWith(
    "zcode",
    expect.objectContaining({
      source: "companion-image",
      path: resource,
      outputSize: { width: 64, height: 32 },
    }),
  );
  expect(loadPng).toHaveBeenCalledTimes(1);
});

it("renders only bounded PNG data URLs and retains the fallback labels", () => {
  expect(isDesktopIconUrl(png)).toBe(true);
  for (const value of [
    png + "\n",
    "data:image/png;base64,PHN2Zz4=",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "https://example.com/logo.png",
    png.slice(0, -1) + "A".repeat(66000),
  ])
    expect(isDesktopIconUrl(value)).toBe(false);
  expect(desktopIconContent("workbuddy", undefined)).toEqual({ mark: "Wb" });
  expect(desktopIconContent("mock", null)).toEqual({ mark: "M" });
});
