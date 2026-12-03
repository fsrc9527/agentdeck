import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { _electron, expect, test, type ElectronApplication } from "@playwright/test";
import {
  Win32Windows,
  type NativeDockMode,
  type NativeWindow,
  type Rectangle,
  type WindowPlacement,
} from "@agentdeck/win-dock";
import {
  discoverDesktops,
  launchDesktop as launchOfficial,
  matchesDesktop,
} from "@agentdeck/win-dock/catalog";
import { launchDesktop } from "./support.js";
import {
  activateTestHost,
  interactiveDesktopAvailable,
  usePhysicalWindowCoordinates,
} from "./windows-support.js";

const ids = ["antigravity", "codex", "claude-code", "opencode", "qoder-cn", "dsh", "workbuddy", "zcode"];
const evidence = resolve("_work/verification");
const matrixPath = join(evidence, "window-embedding-matrix.json");
const fixtureSource = resolve("apps/desktop/test/fixtures/window-proof.cs");
const execute = promisify(execFile);
const diff = (a: Rectangle, b: Rectangle) =>
  Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.width - b.width),
    Math.abs(a.height - b.height),
  );

const visibleTitle = (application: string) => "窗口验证 · " + application;
type IntegratedMode = Exclude<NativeDockMode, "switch_only">;
type Check = { passed: boolean; error?: string };
type Attempt = {
  mode: IntegratedMode;
  checks: Record<string, Check>;
  input?: Record<string, unknown>;
  frameError?: number;
  processSurvived?: boolean;
  restoredWindow?: { before: Rectangle; after?: Rectangle; parent?: string };
  savedPlacement?: { bounds: Rectangle; minimized: boolean; showCommand: number };
};

test("measures every official Desktop against the native embedding and docking acceptance criteria", async () => {
  test.skip(process.platform !== "win32" || process.env.AGENTDECK_WINDOW_EMBED_MATRIX !== "1");
  test.skip(!interactiveDesktopAvailable(), "Unlock the Windows desktop to run the live window matrix.");
  test.setTimeout(540000);
  mkdirSync(evidence, { recursive: true });
  const releaseDpi = usePhysicalWindowCoordinates();
  const probe = new Win32Windows();
  const user32 = createRequire(resolve("packages/win-dock/package.json"))("koffi").load("user32.dll");
  const windowFromPoint = user32.func("uintptr_t __stdcall WindowFromPoint(int64_t point)");
  const isChild = user32.func("int __stdcall IsChild(uintptr_t parent, uintptr_t child)");
  const foregroundId = probe.foreground();
  const foreground = foregroundId === "0" ? null : probe.inspect(foregroundId);
  const desktop = await launchDesktop();
  const proofProgram = join(desktop.directory, "window-proof.exe");
  async function proof(operation: string, args: string[]) {
    const { stdout } = await execute(proofProgram, [operation, ...args], {
      timeout: 24000,
      windowsHide: true,
    });
    return stdout.trim();
  }
  let fixture: ElectronApplication | undefined;
  let fixtureInput: Record<string, unknown> | undefined;
  const records: Array<{
    agentType: string;
    available?: boolean;
    attempts: Attempt[];
    hardwareDecision?: string;
    recommendedMode?: string;
    passed?: boolean;
    error?: string;
    wasRunning?: boolean;
    executable?: string;
  }> = [];
  const selected = process.env.AGENTDECK_WINDOW_MATRIX_AGENT;
  const safetyPath = join(evidence, "embedding-crash-probe.json");
  const recovery = existsSync(safetyPath) ? JSON.parse(readFileSync(safetyPath, "utf8")) : null;
  const dockOnly = process.env.AGENTDECK_WINDOW_MATRIX_DOCK_ONLY === "1" || recovery?.safeToDefault !== true;
  const { page, application } = desktop;
  const viewport = page.locator(".desktop-viewport");
  const rail = page.getByRole("navigation", { name: "已打开的 Desktop" });
  const menu = page.getByRole("button", { name: "当前 Desktop 菜单" });
  const host = await application.browserWindow(page);
  const hostId = await activateTestHost(host, probe);
  const displays = await application.evaluate(({ screen }) =>
    screen.getAllDisplays().map(({ bounds, scaleFactor }) => ({ bounds, scaleFactor })),
  );
  const bestBounds = await application.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea);
  const baseline = {
    x: bestBounds.x + 8,
    y: bestBounds.y + 8,
    width: bestBounds.width - 16,
    height: bestBounds.height - 16,
  };
  const initialRecords: typeof records =
    (selected || dockOnly) && existsSync(matrixPath) ? JSON.parse(readFileSync(matrixPath, "utf8")).apps : [];
  const save = () =>
    writeFileSync(
      matrixPath,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          displays,
          modelRequests: 0,
          fixtureInput,
          crashProbe: recovery,
          passed: ids.every(
            (id) => [...records, ...initialRecords].find((row) => row.agentType === id)?.passed,
          ),
          apps: [
            ...initialRecords.filter(
              (app: { agentType: string }) => !records.some((row) => row.agentType === app.agentType),
            ),
            ...records,
          ],
        },
        null,
        2,
      ) + "\n",
    );
  const bindings = () => page.evaluate(() => window.agentdeck.nativeWindows({ action: "state" }));
  const open = (displayName: string) =>
    desktop.admin("/admin/open", { agentType: "mock", cwd: desktop.directory, displayName });
  const select = (label: string) => rail.getByRole("button", { name: label, exact: true }).click();
  const attach = (instanceId: string, window: NativeWindow, mode: IntegratedMode) => {
    const { id, processId, startedAt, executable } = window;
    return page.evaluate(
      ({ instanceId, identity, mode }) =>
        globalThis.window.agentdeck.nativeWindows({
          action: "attach",
          instanceId,
          window: identity,
          mode,
          allowOther: true,
        }),
      { instanceId, identity: { id, processId, startedAt, executable }, mode },
    );
  };
  const detach = (instanceId: string) =>
    page.evaluate(
      (instanceId) => window.agentdeck.nativeWindows({ action: "detach", instanceId }),
      instanceId,
    );
  const targetRect = async () => {
    const relative = await viewport.boundingBox();
    if (!relative) throw new Error("AgentDeck viewport is unavailable");
    return application.evaluate(({ BrowserWindow, screen }, box) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const content = window.getContentBounds();
      const zoom = window.webContents.getZoomFactor();
      return screen.dipToScreenRect(window, {
        x: Math.round(content.x + box.x * zoom),
        y: Math.round(content.y + box.y * zoom),
        width: Math.round(box.width * zoom),
        height: Math.round(box.height * zoom),
      });
    }, relative);
  };
  function above(upper: string, lower: string) {
    let cursor = lower;
    for (let i = 0; i < 256; i++) {
      cursor = probe.previous(cursor);
      if (cursor === upper) return true;
      if (cursor === "0") return false;
    }
    return false;
  }
  async function framed(window: NativeWindow, mode: IntegratedMode) {
    const target = await targetRect();
    const parent = mode === "embedded" ? hostId : "0";
    const measure = () => (mode === "embedded" ? probe.clientBounds(window.id) : probe.frame(window));
    try {
      await expect
        .poll(
          () => {
            const actual = measure();
            return actual && probe.parent(window.id) === parent && probe.isVisible(window.id)
              ? diff(target, actual)
              : Infinity;
          },
          { timeout: 3500 },
        )
        .toBeLessThanOrEqual(2);
    } catch {
      const view = (await bindings()).bindings.find((binding) => binding.window.id === window.id);
      throw new Error(
        JSON.stringify({
          expected: target,
          actual: measure(),
          parent: probe.parent(window.id),
          visible: probe.isVisible(window.id),
          expectedParent: parent,
          previous: probe.previous(hostId),
          actualMode: view?.mode,
          binding: view?.state,
          message: view?.message,
          selectedLabel: await page.locator(".desktop-name").textContent(),
        }),
      );
    }
    const view = (await bindings()).bindings.find((binding) => binding.window.id === window.id);
    expect(view, view?.message).toMatchObject({ mode, state: "connected" });
    if (mode === "docked") expect(probe.previous(hostId)).toBe(window.id);
    return diff(target, (mode === "embedded" ? probe.clientBounds(window.id) : probe.frame(window))!);
  }
  async function displayed(window: NativeWindow) {
    const target = await targetRect();
    const parent = BigInt("0x" + window.id);
    const points = [0.2, 0.38, 0.55].map((column) => {
      const x = Math.round(target.x + target.width * column);
      const y = Math.round(target.y + target.height * 0.59);
      return BigInt.asIntN(64, (BigInt(y) << 32n) | BigInt(x >>> 0));
    });
    await expect
      .poll(
        () =>
          points.filter((point) => {
            const hit = BigInt(windowFromPoint(point));
            return (
              hit === parent ||
              Boolean(isChild(parent, hit)) ||
              (hit !== 0n && probe.rootOwner(hit.toString(16)) === window.id)
            );
          }).length,
        { timeout: 4500, message: "The compositor must hit the Desktop inside the uncovered viewport" },
      )
      .toBeGreaterThanOrEqual(2)
      .catch(() => {
        const hits = points.map((point) => {
          const id = BigInt(windowFromPoint(point)).toString(16);
          if (id === "0") return { id };
          const actual = probe.inspect(id);
          return { id, root: probe.rootOwner(id), program: actual?.executable.split(/[\\/]/).at(-1) };
        });
        throw new Error(
          JSON.stringify({
            expectedWindow: window.id,
            host: hostId,
            foreground: probe.foreground(),
            previous: probe.previous(hostId),
            hits,
          }),
        );
      });
  }
  const screenshot = async (filename: string) => {
    const frame = probe.clientBounds(hostId)!;
    await proof("screenshot", [
      join(evidence, filename),
      String(frame.x),
      String(frame.y),
      String(frame.width),
      String(frame.height),
    ]);
  };

  try {
    const dotnet = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319");
    await execute(
      join(dotnet, "csc.exe"),
      [
        "/nologo",
        "/target:exe",
        "/platform:x64",
        "/out:" + proofProgram,
        ...["UIAutomationClient", "UIAutomationTypes", "WindowsBase"].map(
          (name) => "/r:" + join(dotnet, "WPF", name + ".dll"),
        ),
        "/r:System.Drawing.dll",
        "/r:System.Web.Extensions.dll",
        fixtureSource,
      ],
      { timeout: 16000, windowsHide: true },
    );
    const registration = await discoverDesktops();
    const requireDesktop = createRequire(resolve("apps/desktop/package.json"));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    fixture = await _electron.launch({
      executablePath: requireDesktop("electron"),
      args: [
        resolve("apps/desktop/test/fixtures/native-window.cjs"),
        "--fixture-profile=" + join(desktop.directory, "matrix-profile"),
      ],
      env,
    });
    await expect
      .poll(() => fixture!.evaluate(() => Boolean((globalThis as any).nativeWindowFixture)))
      .toBe(true);
    const fixtureWindows: Array<{ id: string; title: string }> = await fixture.evaluate(() =>
      (globalThis as any).nativeWindowFixture.details(),
    );
    const fixturePages = await Promise.all(
      fixture.windows().map(async (page) => [await page.title(), page] as const),
    );
    const byTitle = new Map(fixturePages);
    const outside = await fixture.browserWindow(byTitle.get(fixtureWindows[1]!.title)!);
    const partner = await fixture.browserWindow(byTitle.get(fixtureWindows[0]!.title)!);
    await outside.evaluate(
      (window, bounds) =>
        window.setBounds({ width: 370, height: 270, x: bounds.x + bounds.width - 380, y: bounds.y + 52 }),
      bestBounds,
    );
    const helper = await open("切换验证窗口");
    const helperWindow = probe.inspect(fixtureWindows[0]!.id)!;
    await select("切换验证窗口");
    await attach(helper.instanceId, helperWindow, "docked");
    try {
      await framed(helperWindow, "docked");
      fixtureInput = JSON.parse(await proof("input", [helperWindow.id]));
    } catch (error) {
      fixtureInput = { error: (error as Error).message };
    }

    for (const type of ids.filter((id) => !selected || id === selected)) {
      const prior = initialRecords.find((app) => app.agentType === type);
      const row: (typeof records)[number] = {
        agentType: type,
        attempts: dockOnly ? (prior?.attempts.filter((attempt) => attempt.mode === "embedded") ?? []) : [],
      };
      records.push(row);
      const label = visibleTitle(type);
      let instanceId: string | undefined;
      try {
        const find = () => probe.list().find((item) => matchesDesktop(type, item.executable));
        let window = find();
        row.wasRunning = Boolean(window);
        if (!window) {
          const launcher = registration.find((item) => item.agentType === type)?.launcher;
          if (!launcher) throw new Error("Official desktop launcher not found");
          await launchOfficial(launcher);
          for (let i = 0; i < 60 && !window; i++) {
            await delay(300);
            window = find();
          }
        }
        if (!window) throw new Error("Official main HWND didn't appear");
        row.available = true;
        row.executable = window.executable;
        instanceId = (await open(label)).instanceId as string;
        const testedId = instanceId;
        for (const mode of (dockOnly ? ["docked"] : ["embedded", "docked"]) as IntegratedMode[]) {
          const attempt: Attempt = { mode, checks: {} };
          row.attempts.push(attempt);
          const check = async (name: string, run: () => Promise<unknown>) => {
            try {
              await run();
              attempt.checks[name] = { passed: true };
            } catch (error) {
              attempt.checks[name] = {
                passed: false,
                error: (error as Error).message
                  .replace(/\x1b\[[0-9;]*m/g, "")
                  .split("\n")
                  .slice(0, 5)
                  .join(" "),
              };
            }
          };
          await host.evaluate((window, bounds) => window.setBounds(bounds), baseline);
          await select(label);
          const original = probe.capture(window.id);
          attempt.restoredWindow = { before: original.window.bounds };
          try {
            const view = (await attach(testedId, window, mode)).bindings.find(
              (view) => view.instanceId === testedId,
            );
            const journal = join(desktop.directory, "native-windows.json");
            const saved =
              existsSync(journal) &&
              JSON.parse(readFileSync(journal, "utf8")).windows.find(
                (snapshot: WindowPlacement) => snapshot.window.id === window.id,
              );
            if (saved)
              attempt.savedPlacement = {
                bounds: saved.window.bounds,
                minimized: saved.window.minimized,
                showCommand: Buffer.from(saved.placement, "base64").readUInt32LE(8),
              };
            await check("attachment", async () => {
              expect(view, view?.message).toMatchObject({ mode, state: "connected" });
              attempt.frameError = await framed(window, mode);
            });
            if (attempt.checks.attachment?.passed) {
              await check("moveResize", async () => {
                await host.evaluate(
                  (window, r) =>
                    window.setBounds({ x: r.x + 13, y: r.y + 9, width: r.width - 26, height: r.height - 18 }),
                  baseline,
                );
                await framed(window, mode);
              });
              await check("blurNoBlank", async () => {
                if (type === "opencode" && mode === "docked") {
                  await activateTestHost(host, probe);
                  await framed(window, mode);
                  await displayed(window);
                  await screenshot("embedding-active.png");
                }
                const id = await activateTestHost(outside, probe);
                await framed(window, mode);
                expect(probe.foreground()).toBe(id);
                expect(above(id, mode === "embedded" ? hostId : window.id)).toBe(true);
                await displayed(window);
                if (type === "opencode" && mode === "docked")
                  await screenshot("embedding-blurred-no-blank.png");
              });
              await check("mouseKeyboardIme", async () => {
                const input = JSON.parse(await proof("input", [window.id]));
                attempt.input = input;
                expect(input, input.Reason).toMatchObject({
                  Clicked: true,
                  Keyboard: true,
                  Ime: true,
                  EditorRestored: true,
                  LayoutRestored: true,
                });
              });
              await check("overlays", async () => {
                await page.getByRole("button", { name: "协作中心", exact: true }).click();
                await expect.poll(() => probe.isVisible(window.id)).toBe(false);
                await page.keyboard.press("Escape");
                await framed(window, mode);
                await menu.click();
                await expect.poll(() => probe.isVisible(window.id)).toBe(false);
                await page.keyboard.press("Escape");
                await framed(window, mode);
              });
              await check("switching", async () => {
                await select("切换验证窗口");
                await expect
                  .poll(() => !probe.isVisible(window.id) && probe.isVisible(helperWindow.id))
                  .toBe(true);
                probe.focus(helperWindow);
                if (probe.foreground() !== helperWindow.id) {
                  await activateTestHost(partner, probe);
                }
                await proof("keys", [helperWindow.id, "2"]);
                await framed(window, mode);
                await expect.poll(() => probe.isVisible(helperWindow.id)).toBe(false);
              });
            }
          } finally {
            await check("restoration", async () => {
              try {
                await detach(testedId);
              } catch {
                // Recover from a terminated test host without reusing a changed window identity.
                probe.restore({ ...original, embedded: mode === "embedded" });
              }
              attempt.processSurvived = probe.matches(original.window);
              expect(attempt.processSurvived).toBe(true);
              await expect
                .poll(
                  () => {
                    const current = probe.capture(window.id);
                    attempt.restoredWindow = {
                      before: original.window.bounds,
                      after: current.window.bounds,
                      parent: probe.parent(window.id),
                    };
                    return {
                      style: current.style,
                      exStyle: current.exStyle,
                      topmost: current.topmost,
                      visible: current.window.visible,
                      minimized: current.window.minimized,
                      position: current.window.bounds,
                      parent: probe.parent(window.id),
                    };
                  },
                  { timeout: 3000 },
                )
                .toEqual({
                  style: original.style,
                  exStyle: original.exStyle,
                  topmost: original.topmost,
                  visible: original.window.visible,
                  minimized: original.window.minimized,
                  position: original.window.bounds,
                  parent: "0",
                });
            });
          }
          if (!attempt.checks.restoration?.passed) break;
        }
        const embedded = row.attempts.find((attempt) => attempt.mode === "embedded");
        row.recommendedMode =
          recovery?.safeToDefault &&
          embedded &&
          Object.keys(embedded.checks).length === 7 &&
          Object.values(embedded.checks).every((check) => check.passed)
            ? "embedded"
            : "docked";
        if (!recovery?.safeToDefault)
          row.hardwareDecision = "Cross-process HWND crash recovery did not pass its isolated probe.";
        const chosen = row.attempts.find((attempt) => attempt.mode === row.recommendedMode);
        row.passed = Boolean(
          chosen &&
            Object.keys(chosen.checks).length === 7 &&
            Object.values(chosen.checks).every((check) => check.passed),
        );
      } catch (error) {
        row.error = (error as Error).message.split("\n")[0];
      } finally {
        if (instanceId) await desktop.admin("/admin/close", { instanceId }).catch(() => {});
        save();
        console.log(JSON.stringify({ windowMatrix: row }));
      }
    }
    await detach(helper.instanceId);
    expect(
      records.filter((row) => !row.passed).map((row) => row.agentType),
      "Every Desktop must pass the seven checks in its selected mode. See the matrix for failed checks.",
    ).toEqual([]);
  } finally {
    save();
    try {
      await fixture?.close();
    } finally {
      await desktop.close();
      if (foreground && probe.matches(foreground)) probe.focus(foreground);
      releaseDpi();
    }
  }
});
