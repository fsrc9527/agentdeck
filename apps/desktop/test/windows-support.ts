import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, type ElectronApplication } from "@playwright/test";
import { Win32Windows } from "@agentdeck/win-dock";

type TestWindow = Awaited<ReturnType<ElectronApplication["browserWindow"]>>;

export function interactiveDesktopAvailable() {
  const require = createRequire(resolve("packages/win-dock/package.json"));
  const user = require("koffi").load("user32.dll");
  const open = user.func(
    "uintptr_t __stdcall OpenInputDesktop(uint32_t flags, int inherit, uint32_t access)",
  );
  const info = user.func(
    "int __stdcall GetUserObjectInformationW(uintptr_t object, int index, void* output, uint32_t size, void* needed)",
  );
  const close = user.func("int __stdcall CloseDesktop(uintptr_t desktop)");
  const desktop = open(0, 0, 1); // DESKTOP_READOBJECTS
  if (!desktop) return false;
  try {
    const name = Buffer.alloc(256);
    return Boolean(
      info(desktop, 2, name, name.length, Buffer.alloc(4)) &&
        name.toString("utf16le").split("\0")[0] === "Default",
    );
  } finally {
    close(desktop);
  }
}

export function usePhysicalWindowCoordinates() {
  const require = createRequire(resolve("packages/win-dock/package.json"));
  const user = require("koffi").load("user32.dll");
  const setContext = user.func("intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)");
  const previous = setContext(-4n); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
  if (!previous) throw new Error("Cannot measure native windows in the host's physical coordinate space.");
  return () => {
    setContext(previous);
  };
}

/** Playwright's CDP pointer events do not make a Win32 window the foreground window. */
export async function activateTestHost(host: TestWindow, probe: Win32Windows) {
  const id = await host.evaluate((window) => {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return window.getNativeWindowHandle().readBigUInt64LE().toString(16);
  });
  await delay(150);
  if (probe.foreground() === id) return id;

  const old = await host.evaluate((window) => {
    const top = window.isAlwaysOnTop();
    window.setAlwaysOnTop(true);
    window.moveTop();
    return top;
  });
  try {
    const own = probe.inspect(id);
    const frame = own && probe.frame(own);
    if (!frame) throw new Error("The AgentDeck test window has no visible frame.");
    const require = createRequire(resolve("packages/win-dock/package.json"));
    const user = require("koffi").load("user32.dll");
    const fromPoint = user.func("uintptr_t __stdcall WindowFromPoint(int64_t point)");
    const getCursor = user.func("int __stdcall GetCursorPos(void* point)");
    const setCursor = user.func("int __stdcall SetCursorPos(int32_t x, int32_t y)");
    const click = user.func(
      "void __stdcall mouse_event(uint32_t flags, uint32_t x, uint32_t y, uint32_t data, uintptr_t extra)",
    );
    let point: { x: number; y: number } | undefined;
    await expect
      .poll(
        () => {
          const xOffsets = [
            44,
            70,
            24,
            Math.round(frame.width * 0.4),
            Math.round(frame.width * 0.5),
            Math.round(frame.width * 0.6),
          ];
          point = [20, 31, 46, 67, 91]
            .flatMap((y) => xOffsets.map((x) => ({ x: frame.x + x, y: frame.y + y })))
            .find(({ x, y }) => {
              const handle = fromPoint(BigInt.asIntN(64, (BigInt(y) << 32n) | BigInt(x >>> 0)));
              return Boolean(handle) && probe.rootOwner(BigInt(handle).toString(16)) === id;
            });
          return Boolean(point);
        },
        { timeout: 3000, message: "A hit-tested input point must belong to the expected test window." },
      )
      .toBe(true);
    const { x, y } = point!;
    const original = Buffer.alloc(8);
    expect(Boolean(getCursor(original))).toBe(true);
    try {
      expect(Boolean(setCursor(x, y))).toBe(true);
      click(2, 0, 0, 0, 0n);
      click(4, 0, 0, 0, 0n);
    } finally {
      setCursor(original.readInt32LE(0), original.readInt32LE(4));
    }
    await expect.poll(() => probe.foreground(), { timeout: 3000 }).toBe(id);
  } finally {
    await host.evaluate((window, restore) => window.setAlwaysOnTop(restore), old);
  }
  return id;
}
