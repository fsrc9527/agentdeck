const { app, BrowserWindow } = require("electron");
const koffi = require("koffi");
app.commandLine.appendSwitch("force-renderer-accessibility");
process.on("uncaughtException", (error) => {
  console.error(error.stack);
  app.exit(1);
});
const profile = process.argv
  .find((value) => value.startsWith("--fixture-profile="))
  ?.slice("--fixture-profile=".length);
if (!profile || !require("node:path").isAbsolute(profile)) {
  console.error("Pass an absolute --fixture-profile directory.");
  app.exit(1);
}
require("node:fs").mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
const user = koffi.load("user32.dll"),
  dwm = koffi.load("dwmapi.dll");
const frame = dwm.func(
  "int __stdcall DwmGetWindowAttribute(uintptr_t window, uint32_t attribute, void* value, uint32_t size)",
);
const parent = user.func("uintptr_t __stdcall GetParent(uintptr_t window)");
const visible = user.func("int __stdcall IsWindowVisible(uintptr_t window)");
const bounds = user.func("int __stdcall GetWindowRect(uintptr_t window, void* rectangle)");
const style = user.func("intptr_t __stdcall GetWindowLongPtrW(uintptr_t window, int index)");
const windows = [];
app.whenReady().then(async () => {
  for (const [index, suffix] of ["A", "B"].entries()) {
    const title = `AgentDeck native fixture ${process.pid} ${suffix}`;
    const window = new BrowserWindow({
      x: 110 + index * 560,
      y: 160,
      width: 520,
      height: 420,
      minWidth: 350,
      minHeight: 260,
      show: false,
    });
    windows.push(window);
    await window.loadURL(
      "data:text/html;charset=utf-8," +
        encodeURIComponent(
          `<title>${title}</title><body style="margin:0;background:${index ? "#16384a" : "#1d4036"};color:#e5eee9;font:18px Segoe UI;padding:28px"><h2>${suffix} · 官方窗口夹具</h2><p>真实独立 Electron 进程中的顶层窗口</p><input aria-label="中文输入验证" placeholder="中文输入验证" style="font:16px Segoe UI;padding:12px;width:85%"></body>`,
        ),
    );
    window.showInactive();
  }
  globalThis.nativeWindowFixture = {
    details: () =>
      windows.map((window) => {
        const handle = window.getNativeWindowHandle().readBigUInt64LE(),
          rectangle = Buffer.alloc(16);
        const owner = parent(handle);
        if (owner || frame(handle, 9, rectangle, 16) !== 0) bounds(handle, rectangle);
        return {
          id: handle.toString(16),
          title: window.getTitle(),
          visible: Boolean(visible(handle)),
          focused: window.isFocused(),
          minimized: window.isMinimized(),
          parent: Number(owner),
          bounds: window.getBounds(),
          style: BigInt.asUintN(32, BigInt(style(handle, -16))).toString(),
          exStyle: BigInt.asUintN(32, BigInt(style(handle, -20))).toString(),
          frame: {
            x: rectangle.readInt32LE(0),
            y: rectangle.readInt32LE(4),
            width: rectangle.readInt32LE(8) - rectangle.readInt32LE(0),
            height: rectangle.readInt32LE(12) - rectangle.readInt32LE(4),
          },
        };
      }),
    move: (index, x, y) => windows[index].setPosition(x, y),
  };
});
app.on("window-all-closed", () => app.quit());
