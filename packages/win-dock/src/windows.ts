import koffi from "koffi";
import type { Rectangle } from "./geometry.js";
import type { NativeWindowIdentity, NativeWindow, WindowBackend, WindowPlacement } from "./types.js";

const idOf = (value: number | bigint) => BigInt(value).toString(16);
const handleOf = (id: string) => {
  if (!/^[a-f\d]{1,16}$/i.test(id) || BigInt("0x" + id) === 0n)
    throw new Error("Invalid native window handle.");
  return BigInt("0x" + id);
};
const rectangleOf = (value: Buffer): Rectangle => ({
  x: value.readInt32LE(0),
  y: value.readInt32LE(4),
  width: value.readInt32LE(8) - value.readInt32LE(0),
  height: value.readInt32LE(12) - value.readInt32LE(4),
});
const STYLE = -16;
const EX_STYLE = -20;
const CHILD = 0x40000000n;
const CLIP_CHILDREN = 0x02000000n;
const CLIP_SIBLINGS = 0x04000000n;
const VISIBLE = 0x10000000n;
const MINIMIZED = 0x20000000n;
const MAXIMIZED = 0x01000000n;
const SHOW_STATE = VISIBLE | MINIMIZED | MAXIMIZED;
const TOP_LEVEL_FRAME = 0x80000000n | 0x00c00000n | 0x00040000n | 0x00020000n | 0x00010000n | 0x00080000n;
const EXTENDED_FRAME = 0x1n | 0x100n | 0x200n | 0x20000n | 0x40000n;
const TOPMOST = 0x8n;
const HWND_TOPMOST = BigInt.asUintN(64, -1n);
const HWND_NOTOPMOST = BigInt.asUintN(64, -2n);
const PREVIOUS_WINDOW = 3;
const NO_SIZE = 0x1;
const NO_MOVE = 0x2;
const NO_ZORDER = 0x4;
const NO_ACTIVATE = 0x10;
const FRAME_CHANGED = 0x20;
const SHOW_WINDOW = 0x40;
const NO_OWNER_ZORDER = 0x200;
const NO_SEND_CHANGING = 0x400;
const STATIONARY = NO_MOVE | NO_SIZE | NO_ACTIVATE | NO_OWNER_ZORDER;
let callbackTypes:
  | { enumeration: ReturnType<typeof koffi.proto>; event: ReturnType<typeof koffi.proto> }
  | undefined;

/** Call watch() on Electron's message-loop thread. */
export class Win32Windows implements WindowBackend {
  private readonly user;
  private readonly kernel;
  private readonly security;
  private readonly dwm;
  private readonly enumerate;
  private readonly valid;
  private readonly visible;
  private readonly iconic;
  private readonly zoomed;
  private readonly windowText;
  private readonly windowProcess;
  private readonly getWindow;
  private readonly getParent;
  private readonly getDesktopWindow;
  private readonly setParent;
  private readonly ancestor;
  private readonly getRectangle;
  private readonly getClientRectangle;
  private readonly clientToScreen;
  private readonly getPlacement;
  private readonly setPlacement;
  private readonly getStyle;
  private readonly setStyle;
  private readonly setPosition;
  private readonly show;
  private readonly showSync;
  private readonly setForeground;
  private readonly getForeground;
  private readonly windowAttribute;
  private readonly openProcess;
  private readonly processTimes;
  private readonly processImage;
  private readonly closeHandle;
  private readonly openToken;
  private readonly tokenInformation;
  private readonly setHook;
  private readonly unhook;
  private readonly lastError;
  private readonly setLastError;
  private readonly sendMessageTimeout;
  private readonly getDpiContext;
  private readonly getDpiAwareness;
  private readonly selfElevated;

  constructor() {
    if (process.platform !== "win32" || process.arch !== "x64")
      throw new Error("原生窗口同步需要 Windows x64。");
    this.user = koffi.load("user32.dll");
    this.kernel = koffi.load("kernel32.dll");
    this.security = koffi.load("advapi32.dll");
    this.dwm = koffi.load("dwmapi.dll");
    callbackTypes ??= {
      enumeration: koffi.proto("int __stdcall AgentDeckEnumWindow(uintptr_t window, intptr_t parameter)"),
      event: koffi.proto(
        "void __stdcall AgentDeckWindowEvent(uintptr_t hook, uint32_t event, uintptr_t window, int32_t objectId, int32_t childId, uint32_t threadId, uint32_t time)",
      ),
    };
    this.enumerate = this.user.func("int __stdcall EnumWindows(void* callback, intptr_t parameter)");
    this.valid = this.user.func("int __stdcall IsWindow(uintptr_t window)");
    this.visible = this.user.func("int __stdcall IsWindowVisible(uintptr_t window)");
    this.iconic = this.user.func("int __stdcall IsIconic(uintptr_t window)");
    this.zoomed = this.user.func("int __stdcall IsZoomed(uintptr_t window)");
    this.windowText = this.user.func(
      "int __stdcall GetWindowTextW(uintptr_t window, void* text, int length)",
    );
    this.windowProcess = this.user.func(
      "uint32_t __stdcall GetWindowThreadProcessId(uintptr_t window, void* processId)",
    );
    this.getWindow = this.user.func("uintptr_t __stdcall GetWindow(uintptr_t window, uint32_t command)");
    this.getParent = this.user.func("uintptr_t __stdcall GetParent(uintptr_t window)");
    this.getDesktopWindow = this.user.func("uintptr_t __stdcall GetDesktopWindow()");
    this.setParent = this.user.func("uintptr_t __stdcall SetParent(uintptr_t child, uintptr_t parent)");
    this.ancestor = this.user.func("uintptr_t __stdcall GetAncestor(uintptr_t window, uint32_t flags)");
    this.getRectangle = this.user.func("int __stdcall GetWindowRect(uintptr_t window, void* rectangle)");
    this.getClientRectangle = this.user.func(
      "int __stdcall GetClientRect(uintptr_t window, void* rectangle)",
    );
    this.clientToScreen = this.user.func("int __stdcall ClientToScreen(uintptr_t window, void* point)");
    this.getPlacement = this.user.func("int __stdcall GetWindowPlacement(uintptr_t window, void* placement)");
    this.setPlacement = this.user.func("int __stdcall SetWindowPlacement(uintptr_t window, void* placement)");
    this.getStyle = this.user.func("intptr_t __stdcall GetWindowLongPtrW(uintptr_t window, int index)");
    this.setStyle = this.user.func(
      "intptr_t __stdcall SetWindowLongPtrW(uintptr_t window, int index, intptr_t value)",
    );
    this.setPosition = this.user.func(
      "int __stdcall SetWindowPos(uintptr_t window, uintptr_t after, int x, int y, int width, int height, uint32_t flags)",
    );
    this.show = this.user.func("int __stdcall ShowWindowAsync(uintptr_t window, int command)");
    this.showSync = this.user.func("int __stdcall ShowWindow(uintptr_t window, int command)");
    this.sendMessageTimeout = this.user.func(
      "uintptr_t __stdcall SendMessageTimeoutW(uintptr_t window, uint32_t message, uintptr_t wParam, intptr_t lParam, uint32_t flags, uint32_t timeout, void* result)",
    );
    this.getDpiContext = this.user.func("intptr_t __stdcall GetWindowDpiAwarenessContext(uintptr_t window)");
    this.getDpiAwareness = this.user.func(
      "int __stdcall GetAwarenessFromDpiAwarenessContext(intptr_t context)",
    );
    this.setForeground = this.user.func("int __stdcall SetForegroundWindow(uintptr_t window)");
    this.getForeground = this.user.func("uintptr_t __stdcall GetForegroundWindow()");
    this.windowAttribute = this.dwm.func(
      "int __stdcall DwmGetWindowAttribute(uintptr_t window, uint32_t attribute, void* value, uint32_t size)",
    );
    this.openProcess = this.kernel.func(
      "uintptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t processId)",
    );
    this.processTimes = this.kernel.func(
      "int __stdcall GetProcessTimes(uintptr_t process, void* created, void* exited, void* kernel, void* user)",
    );
    this.processImage = this.kernel.func(
      "int __stdcall QueryFullProcessImageNameW(uintptr_t process, uint32_t flags, void* name, void* size)",
    );
    this.closeHandle = this.kernel.func("int __stdcall CloseHandle(uintptr_t handle)");
    this.lastError = this.kernel.func("uint32_t __stdcall GetLastError()");
    this.setLastError = this.kernel.func("void __stdcall SetLastError(uint32_t error)");
    this.openToken = this.security.func(
      "int __stdcall OpenProcessToken(uintptr_t process, uint32_t access, void* token)",
    );
    this.tokenInformation = this.security.func(
      "int __stdcall GetTokenInformation(uintptr_t token, int informationClass, void* information, uint32_t size, void* returned)",
    );
    this.setHook = this.user.func(
      "uintptr_t __stdcall SetWinEventHook(uint32_t first, uint32_t last, uintptr_t module, void* callback, uint32_t processId, uint32_t threadId, uint32_t flags)",
    );
    this.unhook = this.user.func("int __stdcall UnhookWinEvent(uintptr_t hook)");
    this.selfElevated = this.processInfo(process.pid)?.elevated === true;
  }

  private processInfo(pid: number, detectElevation = true) {
    const process = this.openProcess(0x1000, 0, pid);
    if (!process) return null;
    try {
      const created = Buffer.alloc(8),
        unused = [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)];
      if (!this.processTimes(process, created, ...unused)) return null;
      const name = Buffer.alloc(65536),
        size = Buffer.alloc(4);
      size.writeUInt32LE(name.length / 2);
      if (!this.processImage(process, 0, name, size)) return null;
      const token = Buffer.alloc(8),
        elevation = Buffer.alloc(4),
        returned = Buffer.alloc(4);
      let elevated: boolean | null = null;
      if (detectElevation && this.openToken(process, 8, token)) {
        try {
          if (this.tokenInformation(token.readBigUInt64LE(), 20, elevation, 4, returned))
            elevated = elevation.readUInt32LE() !== 0;
        } finally {
          this.closeHandle(token.readBigUInt64LE());
        }
      }
      return {
        executable: name.toString("utf16le", 0, size.readUInt32LE() * 2),
        startedAt: created.readBigUInt64LE().toString(),
        elevated,
      };
    } finally {
      this.closeHandle(process);
    }
  }
  inspect(id: string): NativeWindow | null {
    const window = handleOf(id);
    if (!this.valid(window)) return null;
    const pid = Buffer.alloc(4);
    this.windowProcess(window, pid);
    const info = this.processInfo(pid.readUInt32LE());
    if (!info) return null;
    const text = Buffer.alloc(2048),
      length = this.windowText(window, text, text.length / 2),
      rectangle = Buffer.alloc(16);
    if (!this.getRectangle(window, rectangle)) return null;
    return {
      id,
      processId: pid.readUInt32LE(),
      ...info,
      elevated: info.elevated === null || (info.elevated && !this.selfElevated),
      title: text.toString("utf16le", 0, length * 2),
      visible: Boolean(this.visible(window)),
      minimized: Boolean(this.iconic(window)),
      bounds: rectangleOf(rectangle),
    };
  }
  list() {
    const windows: NativeWindow[] = [];
    const callback = koffi.register((handle: number | bigint) => {
      try {
        if (this.visible(handle) && !this.getWindow(handle, 4)) {
          const cloaked = Buffer.alloc(4);
          this.windowAttribute(handle, 14, cloaked, 4);
          const window = !cloaked.readUInt32LE() ? this.inspect(idOf(handle)) : null;
          if (window?.title && window.processId !== process.pid) {
            let bounds = window.bounds;
            if (window.minimized) {
              const placement = Buffer.alloc(44);
              placement.writeUInt32LE(44);
              if (this.getPlacement(handle, placement)) bounds = rectangleOf(placement.subarray(28));
            }
            if (bounds.width > 100 && bounds.height > 100) windows.push(window);
          }
        }
      } catch {
        /* A window can disappear during enumeration. */
      }
      return 1;
    }, koffi.pointer(callbackTypes!.enumeration));
    try {
      if (!this.enumerate(callback, 0)) throw new Error(`EnumWindows failed (${this.lastError()}).`);
    } finally {
      koffi.unregister(callback);
    }
    return windows;
  }
  matches(identity: NativeWindowIdentity) {
    const handle = handleOf(identity.id);
    if (!this.valid(handle)) return false;
    const pid = Buffer.alloc(4);
    this.windowProcess(handle, pid);
    if (pid.readUInt32LE() !== identity.processId) return false;
    const info = this.processInfo(identity.processId, false);
    return Boolean(
      info &&
        info.startedAt === identity.startedAt &&
        info.executable.toLowerCase() === identity.executable.toLowerCase(),
    );
  }
  private style(handle: bigint, index: number) {
    return BigInt.asUintN(32, BigInt(this.getStyle(handle, index)));
  }
  private writeStyle(handle: bigint, index: number, value: bigint) {
    if (this.style(handle, index) === value) return;
    this.setLastError(0);
    const previous = this.setStyle(handle, index, BigInt.asIntN(32, value));
    const error = previous ? 0 : this.lastError();
    if (error || this.style(handle, index) !== value) {
      throw new Error(`无法修改窗口样式 (${error})。`);
    }
  }
  private reparent(handle: bigint, parent: bigint) {
    this.setLastError(0);
    const previous = this.setParent(handle, parent);
    const error = previous ? 0 : this.lastError();
    const actual = BigInt(this.getParent(handle));
    if (error || (actual !== parent && !(parent === 0n && actual === BigInt(this.getDesktopWindow())))) {
      throw new Error(`SetParent 无法更改窗口父级 (${error})。`);
    }
  }
  private requireResponsive(handle: bigint) {
    // Test the foreign message pump before synchronous style and parent changes.
    if (!this.sendMessageTimeout(handle, 0, 0n, 0n, 0x22, 250, null)) {
      throw new Error("目标窗口没有及时响应，请恢复该应用后重试。");
    }
  }
  prepareHost(id: string) {
    const handle = handleOf(id);
    this.writeStyle(handle, STYLE, this.style(handle, STYLE) | CLIP_CHILDREN);
  }
  parent(id: string) {
    return idOf(this.getParent(handleOf(id)));
  }
  previous(id: string) {
    return idOf(this.getWindow(handleOf(id), PREVIOUS_WINDOW));
  }
  clientBounds(id: string): Rectangle | null {
    const handle = handleOf(id);
    const rectangle = Buffer.alloc(16);
    const origin = Buffer.alloc(8);
    if (!this.getClientRectangle(handle, rectangle) || !this.clientToScreen(handle, origin)) return null;
    return { ...rectangleOf(rectangle), x: origin.readInt32LE(0), y: origin.readInt32LE(4) };
  }
  capture(id: string): WindowPlacement {
    const window = this.inspect(id);
    if (!window) throw new Error("目标窗口已关闭。");
    if (this.getWindow(handleOf(id), 4) || BigInt(this.ancestor(handleOf(id), 2)) !== handleOf(id))
      throw new Error("请选择应用的顶层主窗口。");
    const placement = Buffer.alloc(44);
    placement.writeUInt32LE(44);
    if (!this.getPlacement(handleOf(id), placement))
      throw new Error(`GetWindowPlacement failed (${this.lastError()}).`);
    const handle = handleOf(id);
    const style = this.style(handle, STYLE);
    const exStyle = this.style(handle, EX_STYLE);
    return {
      window,
      placement: placement.toString("base64"),
      topmost: (exStyle & TOPMOST) !== 0n,
      style: style.toString(),
      exStyle: exStyle.toString(),
      embedded: false,
    };
  }
  frame(identity: NativeWindowIdentity) {
    if (!this.matches(identity)) return null;
    const handle = handleOf(identity.id);
    if (this.style(handle, STYLE) & CHILD) return this.clientBounds(identity.id);
    const rectangle = Buffer.alloc(16);
    if (this.windowAttribute(handle, 9, rectangle, 16) === 0) return rectangleOf(rectangle);
    return this.getRectangle(handle, rectangle) ? rectangleOf(rectangle) : null;
  }
  embed(snapshot: WindowPlacement, hostId: string, target: Rectangle) {
    if (!this.matches(snapshot.window)) throw new Error("目标窗口已关闭或已被其他进程替换。");
    const child = handleOf(snapshot.window.id);
    const host = handleOf(hostId);
    const hostDpi = this.getDpiAwareness(this.getDpiContext(host));
    const childDpi = this.getDpiAwareness(this.getDpiContext(child));
    if (hostDpi < 0 || hostDpi !== childDpi) {
      throw new Error("窗口 DPI 感知模式不同，跨进程内嵌会改变目标应用的缩放状态。");
    }
    this.requireResponsive(child);
    if (this.iconic(child) || this.zoomed(child)) this.showSync(child, 4); // SW_SHOWNOACTIVATE
    const style = this.style(child, STYLE) & ~(TOP_LEVEL_FRAME | MINIMIZED | MAXIMIZED);
    const exStyle = this.style(child, EX_STYLE) & ~EXTENDED_FRAME;
    this.writeStyle(child, STYLE, style | CHILD | CLIP_SIBLINGS | VISIBLE);
    this.writeStyle(child, EX_STYLE, exStyle);
    try {
      this.reparent(child, host);
    } catch (error) {
      this.writeStyle(child, STYLE, BigInt(snapshot.style));
      this.writeStyle(child, EX_STYLE, BigInt(snapshot.exStyle));
      throw error;
    }
    this.moveEmbedded(child, hostId, target, FRAME_CHANGED);
  }
  layoutEmbedded(identity: NativeWindowIdentity, hostId: string, target: Rectangle) {
    if (!this.matches(identity)) throw new Error("目标窗口已关闭或已被其他进程替换。");
    const child = handleOf(identity.id);
    if (BigInt(this.getParent(child)) !== handleOf(hostId)) throw new Error("嵌入窗口已离开宿主。");
    this.moveEmbedded(child, hostId, target);
  }
  private moveEmbedded(child: bigint, hostId: string, target: Rectangle, frame = 0) {
    this.requireResponsive(child);
    const hostClient = this.clientBounds(hostId);
    const client = this.clientBounds(idOf(child));
    const outer = Buffer.alloc(16);
    if (!hostClient || !client || !this.getRectangle(child, outer)) {
      throw new Error("无法读取窗口的客户端原点。");
    }
    const bounds = rectangleOf(outer);
    const flags = frame | NO_ACTIVATE | SHOW_WINDOW | NO_SEND_CHANGING;
    if (
      !this.setPosition(
        child,
        0n,
        target.x - hostClient.x + bounds.x - client.x,
        target.y - hostClient.y + bounds.y - client.y,
        target.width + bounds.width - client.width,
        target.height + bounds.height - client.height,
        flags,
      )
    ) {
      throw new Error(`无法布局嵌入窗口 (${this.lastError()})。`);
    }
  }
  isDocked(identity: NativeWindowIdentity, hostId: string) {
    return BigInt(this.getWindow(handleOf(hostId), PREVIOUS_WINDOW)) === handleOf(identity.id);
  }
  dock(identity: NativeWindowIdentity, hostId: string, target: Rectangle) {
    if (!this.matches(identity)) throw new Error("目标窗口已关闭或已被其他进程替换。");
    const handle = handleOf(identity.id),
      host = handleOf(hostId),
      outer = Buffer.alloc(16),
      visible = Buffer.alloc(16);
    this.requireResponsive(handle);
    if (this.iconic(handle) || this.zoomed(handle)) this.showSync(handle, 4); // SW_SHOWNOACTIVATE
    if (!this.getRectangle(handle, outer)) throw new Error("无法读取目标窗口的位置。");
    const bounds = rectangleOf(outer),
      frame = this.windowAttribute(handle, 9, visible, 16) === 0 ? rectangleOf(visible) : bounds;
    const hostTopmost = (this.style(host, EX_STYLE) & TOPMOST) !== 0n;
    if (hostTopmost !== ((this.style(handle, EX_STYLE) & TOPMOST) !== 0n)) {
      const band = hostTopmost ? HWND_TOPMOST : HWND_NOTOPMOST;
      if (!this.setPosition(handle, band, 0, 0, 0, 0, STATIONARY))
        throw new Error(`无法调整贴合窗口的置顶层级 (${this.lastError()})。`);
    }
    // Activating the docked Desktop raises its host immediately underneath it.
    if (this.foreground() === identity.id && !this.isDocked(identity, hostId)) {
      this.setPosition(host, handle, 0, 0, 0, 0, STATIONARY);
    }
    let previous = BigInt(this.getWindow(host, PREVIOUS_WINDOW));
    const placed = previous === handle;
    if (placed) previous = BigInt(this.getWindow(handle, PREVIOUS_WINDOW));
    // A topmost predecessor marks the boundary of the normal z-order band.
    const bandTop = previous !== 0n && (this.style(previous, EX_STYLE) & TOPMOST) !== 0n && !hostTopmost;
    const after = bandTop ? 0n : previous;
    // A queued window position can run after synchronous detachment and undo the restore.
    const flags = NO_ACTIVATE | SHOW_WINDOW | NO_OWNER_ZORDER | NO_SEND_CHANGING | (placed ? NO_ZORDER : 0);
    if (
      !this.setPosition(
        handle,
        after,
        Math.round(target.x + bounds.x - frame.x),
        Math.round(target.y + bounds.y - frame.y),
        Math.round(target.width + bounds.width - frame.width),
        Math.round(target.height + bounds.height - frame.height),
        flags,
      )
    )
      throw new Error(`无法调整窗口位置 (${this.lastError()})。`);
  }
  isVisible(id: string) {
    return Boolean(this.visible(handleOf(id)));
  }
  hide(identity: NativeWindowIdentity) {
    if (!this.matches(identity)) return;
    const handle = handleOf(identity.id);
    this.requireResponsive(handle);
    this.showSync(handle, 0);
  }
  restore(snapshot: WindowPlacement) {
    if (!this.matches(snapshot.window)) return;
    const placement = Buffer.from(snapshot.placement, "base64");
    if (placement.length !== 44 || placement.readUInt32LE() !== 44) throw new Error("窗口恢复记录无效。");
    const style = BigInt(snapshot.style);
    const exStyle = BigInt(snapshot.exStyle);
    if (BigInt.asUintN(32, style) !== style || BigInt.asUintN(32, exStyle) !== exStyle) {
      throw new Error("窗口恢复样式无效。");
    }
    const handle = handleOf(snapshot.window.id);
    this.requireResponsive(handle);
    if (snapshot.embedded || this.getParent(handle)) this.reparent(handle, 0n);
    this.writeStyle(handle, STYLE, (style & ~SHOW_STATE) | (this.style(handle, STYLE) & SHOW_STATE));
    this.writeStyle(handle, EX_STYLE, exStyle);
    if (!this.setPosition(handle, 0n, 0, 0, 0, 0, STATIONARY | FRAME_CHANGED | NO_ZORDER)) {
      throw new Error(`无法恢复窗口边框 (${this.lastError()})。`);
    }
    const maximized = (style & MAXIMIZED) !== 0n;
    placement.writeUInt32LE(placement.readUInt32LE(4) & ~4, 4); // Complete the restore before the host closes.
    const command = !snapshot.window.visible ? 0 : snapshot.window.minimized ? 7 : maximized ? 3 : 4;
    placement.writeUInt32LE(command, 8);
    if (!this.setPlacement(handle, placement)) throw new Error(`无法恢复窗口位置 (${this.lastError()})。`);
    if (!this.setPosition(handle, snapshot.topmost ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0, STATIONARY)) {
      throw new Error(`无法恢复窗口层级 (${this.lastError()})。`);
    }
    if (
      Boolean(this.visible(handle)) !== snapshot.window.visible ||
      Boolean(this.iconic(handle)) !== snapshot.window.minimized ||
      Boolean(this.zoomed(handle)) !== maximized
    ) {
      this.showSync(handle, command);
    }
    if (command === 4) {
      const actual = Buffer.alloc(16);
      if (!this.getRectangle(handle, actual)) throw new Error("无法确认恢复后的窗口位置。");
      const current = rectangleOf(actual);
      const bounds = snapshot.window.bounds;
      // A window can update its normal placement when its non-client frame changes.
      if (
        current.x !== bounds.x ||
        current.y !== bounds.y ||
        current.width !== bounds.width ||
        current.height !== bounds.height
      ) {
        if (
          !this.setPosition(
            handle,
            0n,
            bounds.x,
            bounds.y,
            bounds.width,
            bounds.height,
            NO_ZORDER | NO_ACTIVATE | NO_OWNER_ZORDER | NO_SEND_CHANGING,
          )
        ) {
          throw new Error(`无法恢复原始窗口边界 (${this.lastError()})。`);
        }
      }
    }
  }
  focus(identity: NativeWindowIdentity) {
    if (!this.matches(identity)) return false;
    const handle = handleOf(identity.id);
    this.show(handle, this.iconic(handle) ? 9 : 5);
    return Boolean(this.setForeground(handle));
  }
  rootOwner(id: string) {
    const handle = handleOf(id);
    return idOf(this.ancestor(handle, 3) || handle);
  }
  foreground() {
    const handle = this.getForeground();
    return handle ? this.rootOwner(idOf(handle)) : "0";
  }
  watch(listener: (id: string, foreground: boolean) => void) {
    let stopped = false;
    const callback = koffi.register(
      (_hook: unknown, event: number, window: number | bigint, object: number, child: number) => {
        if (!stopped && window && (event === 3 || (object === 0 && child === 0)))
          listener(idOf(window), event === 3);
      },
      koffi.pointer(callbackTypes!.event),
    );
    const hooks = [
      [3, 3],
      [0x16, 0x17],
      [0x8001, 0x800b],
    ].map(([first, last]) => this.setHook(first, last, 0n, callback, 0, 0, 0));
    if (hooks.some((hook) => !hook)) {
      for (const hook of hooks.filter(Boolean)) this.unhook(hook);
      koffi.unregister(callback);
      throw new Error("无法监听原生窗口事件。");
    }
    return () => {
      if (stopped) return;
      stopped = true;
      for (const hook of hooks) this.unhook(hook);
      koffi.unregister(callback);
    };
  }
}
