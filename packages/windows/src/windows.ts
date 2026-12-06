import koffi from "koffi";

interface DesktopWindow {
  handle: number | bigint;
  processId: number;
  executable: string;
  title: string;
}

let enumeration: ReturnType<typeof koffi.proto> | undefined;

export class DesktopWindows {
  private readonly user = koffi.load("user32.dll");
  private readonly kernel = koffi.load("kernel32.dll");
  private readonly dwm = koffi.load("dwmapi.dll");
  private readonly enumerate = this.user.func(
    "int __stdcall EnumWindows(void* callback, intptr_t parameter)",
  );
  private readonly visible = this.user.func("int __stdcall IsWindowVisible(uintptr_t window)");
  private readonly minimized = this.user.func("int __stdcall IsIconic(uintptr_t window)");
  private readonly owner = this.user.func(
    "uintptr_t __stdcall GetWindow(uintptr_t window, uint32_t command)",
  );
  private readonly text = this.user.func(
    "int __stdcall GetWindowTextW(uintptr_t window, void* title, int length)",
  );
  private readonly threadProcess = this.user.func(
    "uint32_t __stdcall GetWindowThreadProcessId(uintptr_t window, void* processId)",
  );
  private readonly cloaked = this.dwm.func(
    "int __stdcall DwmGetWindowAttribute(uintptr_t window, uint32_t attribute, void* result, uint32_t size)",
  );
  private readonly show = this.user.func("int __stdcall ShowWindowAsync(uintptr_t window, int command)");
  private readonly foreground = this.user.func("int __stdcall SetForegroundWindow(uintptr_t window)");
  private readonly openProcess = this.kernel.func(
    "uintptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)",
  );
  private readonly imageName = this.kernel.func(
    "int __stdcall QueryFullProcessImageNameW(uintptr_t process, uint32_t flags, void* name, void* size)",
  );
  private readonly closeHandle = this.kernel.func("int __stdcall CloseHandle(uintptr_t handle)");

  private processId(handle: DesktopWindow["handle"]) {
    const pid = Buffer.alloc(4);
    this.threadProcess(handle, pid);
    return pid.readUInt32LE();
  }

  private executable(processId: number) {
    const process = this.openProcess(0x1000, 0, processId);
    if (!process) return null;
    try {
      const name = Buffer.alloc(65536);
      const size = Buffer.alloc(4);
      size.writeUInt32LE(name.length / 2);
      return this.imageName(process, 0, name, size)
        ? name.toString("utf16le", 0, size.readUInt32LE() * 2)
        : null;
    } finally {
      this.closeHandle(process);
    }
  }

  list(): DesktopWindow[] {
    enumeration ??= koffi.proto("int __stdcall AgentDeckEnumDesktop(uintptr_t window, intptr_t parameter)");
    const windows: DesktopWindow[] = [];
    const paths = new Map<number, string | null>();
    const callback = koffi.register((handle: DesktopWindow["handle"]) => {
      if (!this.visible(handle) || this.owner(handle, 4)) return 1;
      const cloaked = Buffer.alloc(4);
      this.cloaked(handle, 14, cloaked, cloaked.length);
      if (cloaked.readUInt32LE()) return 1;
      const processId = this.processId(handle);
      if (!processId || processId === process.pid) return 1;
      const buffer = Buffer.alloc(2048);
      const length = this.text(handle, buffer, buffer.length / 2);
      if (!length) return 1;
      if (!paths.has(processId)) paths.set(processId, this.executable(processId));
      const executable = paths.get(processId);
      if (executable)
        windows.push({ handle, processId, executable, title: buffer.toString("utf16le", 0, length * 2) });
      return 1;
    }, koffi.pointer(enumeration));
    try {
      this.enumerate(callback, 0);
      return windows;
    } finally {
      koffi.unregister(callback);
    }
  }

  focus(window: DesktopWindow) {
    const { handle, processId, executable } = window;
    if (this.processId(handle) !== processId || this.executable(processId) !== executable) return false;
    if (this.minimized(handle)) this.show(handle, 9);
    return Boolean(this.foreground(handle));
  }
}
