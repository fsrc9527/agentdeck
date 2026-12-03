import { app, globalShortcut, nativeImage, screen, type BrowserWindow } from "electron";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { discoverDesktops, launchDesktop, matchesDesktop } from "@agentdeck/win-dock/catalog";
import {
  NativeWindowDock,
  readExecutableIcon,
  WindowJournal,
  Win32Windows,
  type NativeDockMode,
  type NativeWindow,
} from "@agentdeck/win-dock";
import type {
  CaptureStatus,
  DesktopInstallation,
  NativeViewport,
  NativeWindowRequest,
  NativeWindowsState,
} from "../preload/types.js";
import { DesktopIcons } from "./desktop-icons.js";

function desktopMode(agentType: string, preference?: NativeDockMode): NativeDockMode {
  const testFixture = process.env.AGENTDECK_MOCK === "1" && agentType === "mock";
  // The Windows crash probe left the child HWND tied to a dead host's input queue.
  // Use the verified top-level mode for official Desktops until crash recovery passes.
  if (preference === "embedded" && !testFixture) {
    throw new Error("此 Desktop 尚未通过跨进程内嵌的崩溃恢复验收，请使用贴合模式。");
  }
  return preference ?? (testFixture ? "embedded" : "docked");
}

export class NativeWindowService {
  private backend?: Win32Windows;
  private dock?: NativeWindowDock;
  private error?: string;
  private agents = new Map<string, { agentType: string }>();
  private readonly captures = new Map<string, CaptureStatus>();
  private readonly pending = new Map<string, AbortController>();
  private readonly activity = new Map<string, number>();
  private readonly listeners: Array<[string, () => void]> = [];
  private readonly shortcuts = new Set<string>();
  private shortcutUpdate?: NodeJS.Immediate;
  private catalogue?: { until: number; items: ReturnType<typeof discoverDesktops> };
  private revision = -1;
  private selected: string | null = null;
  private rectangle: NativeViewport | null = null;
  private hostId?: string;
  private enabled = false;
  private disposed = false;
  private readonly icons = new DesktopIcons(
    (path) => nativeImage.createFromPath(path),
    (path) => app.getFileIcon(path, { size: "large" }),
    (agentType, evidence) => {
      if (process.env.AGENTDECK_DEBUG === "1")
        process.stdout.write(JSON.stringify({ type: "desktop-icon", agentType, ...evidence }) + "\n");
      if (!this.disposed) this.publish();
    },
    (path) => {
      const pixels = readExecutableIcon(path);
      return pixels ? nativeImage.createFromBitmap(pixels, { width: 64, height: 64 }) : undefined;
    },
  );

  constructor(
    private readonly window: BrowserWindow,
    directory: string,
    private readonly api: (path: string, input?: unknown) => Promise<any>,
    private readonly publish: () => void,
    private readonly autoLaunch: () => boolean,
    private readonly selectDesktop: (instanceId: string) => void,
  ) {
    try {
      this.backend = new Win32Windows();
      const journal = new WindowJournal(join(directory, "native-windows.json"));
      journal.recover(this.backend);
      const hostId = window.getNativeWindowHandle().readBigUInt64LE().toString(16);
      this.hostId = hostId;
      this.backend.prepareHost(hostId);
      this.dock = new NativeWindowDock(
        this.backend,
        hostId,
        journal,
        () => {
          publish();
          this.queueShortcuts();
          for (const view of this.dock?.views() ?? []) {
            const agent = this.agents.get(view.instanceId);
            if (
              view.state === "unavailable" &&
              agent &&
              !this.captures.has(view.instanceId) &&
              !this.backend?.matches(view.window)
            ) {
              void this.ensureWindow(view.instanceId, agent.agentType, false, true);
            }
            if (
              view.state === "connected" &&
              agent &&
              matchesDesktop(agent.agentType, view.window.executable)
            ) {
              void this.loadWindowIcon(agent.agentType, view.window.executable);
            }
          }
        },
        (id) => {
          this.activity.delete(id);
          this.activity.set(id, Date.now());
          if (this.activity.size > 64) this.activity.delete(this.activity.keys().next().value!);
          this.queueShortcuts();
        },
      );
      for (const event of [
        "move",
        "resize",
        "maximize",
        "unmaximize",
        "minimize",
        "restore",
        "hide",
        "show",
        "focus",
        "blur",
      ]) {
        const listener = () => {
          this.updateLayout(true);
          if (event === "focus" || event === "blur") this.queueShortcuts();
        };
        window.on(event as any, listener);
        this.listeners.push([event, listener]);
      }
    } catch (error) {
      this.error = (error as Error).message;
    }
  }

  private foregroundDesktop() {
    const binding = this.dock?.views().find((view) => view.instanceId === this.selected);
    const foreground = this.backend?.foreground();
    return (
      this.enabled &&
      binding?.state === "connected" &&
      binding.mode !== "switch_only" &&
      (foreground === binding.window.id || (binding.mode === "embedded" && foreground === this.hostId))
    );
  }

  private queueShortcuts() {
    if (this.disposed || this.shortcutUpdate) return;
    this.shortcutUpdate = setImmediate(() => {
      this.shortcutUpdate = undefined;
      const available = this.foregroundDesktop() ? [...this.agents.keys()].slice(0, 8) : [];
      for (const key of this.shortcuts) {
        if (Number(key.at(-1)) <= available.length) continue;
        globalShortcut.unregister(key);
        this.shortcuts.delete(key);
      }
      for (const index of available.keys()) {
        const key = "Control+" + (index + 1);
        if (
          !this.shortcuts.has(key) &&
          globalShortcut.register(key, () => {
            const instanceId = [...this.agents.keys()][index];
            if (!instanceId || !this.foregroundDesktop() || instanceId === this.selected) return;
            this.focusHost();
            this.selectDesktop(instanceId);
          })
        )
          this.shortcuts.add(key);
      }
    });
  }

  private focusHost() {
    this.window.focus();
    this.window.webContents.focus();
  }

  private catalog() {
    if (!this.catalogue || this.catalogue.until < Date.now()) {
      this.catalogue = { until: Date.now() + 30000, items: discoverDesktops() };
    }
    return this.catalogue.items;
  }
  private async loadWindowIcon(agentType: string, executablePath: string) {
    if (this.disposed || this.icons.has(agentType) || process.env.AGENTDECK_MOCK === "1") return;
    const desktop = (await this.catalog()).find((entry) => entry.agentType === agentType);
    if (!this.disposed)
      await this.icons.load(agentType, { executablePath, packageDirectory: desktop?.packageDirectory });
  }

  async installations(): Promise<DesktopInstallation[]> {
    if (process.env.AGENTDECK_MOCK === "1") return [{ agentType: "mock", name: "Mock", installed: true }];
    const visible = this.backend?.list() ?? [];
    const desktops = await this.catalog();
    return Promise.all(
      desktops.map(async ({ agentType, name, installed, executablePath, packageDirectory }) => {
        const running = visible.find((window) => matchesDesktop(agentType, window.executable));
        const icon = await this.icons.load(agentType, {
          executablePath: executablePath ?? running?.executable,
          packageDirectory,
        });
        return { agentType, name, installed: installed || Boolean(running), icon };
      }),
    );
  }
  state(): NativeWindowsState {
    return {
      supported: Boolean(this.dock),
      error: this.error,
      bindings: this.dock?.views() ?? [],
      captures: Object.fromEntries(this.captures),
      icons: this.icons.snapshot(),
    };
  }
  async synchronizeRegistry() {
    const state = await this.api("/admin/state");
    if (this.disposed || state.sequence < this.revision) return;
    this.revision = state.sequence;
    const previous = this.agents;
    this.agents = new Map(state.agents.map((agent: any) => [agent.instanceId, agent]));
    this.queueShortcuts();
    for (const id of previous.keys())
      if (!this.agents.has(id)) {
        this.pending.get(id)?.abort();
        this.captures.delete(id);
      }
    this.dock?.closeMissing(new Set(this.agents.keys()));
    for (const [id, agent] of this.agents)
      if (!previous.has(id) && agent.agentType !== "mock") {
        void this.ensureWindow(id, agent.agentType, this.autoLaunch());
      }
  }
  private async requireInstance(id: string) {
    await this.synchronizeRegistry();
    const agent = this.agents.get(id);
    if (!agent) throw new Error("请先在侧栏打开 Desktop。");
    return agent;
  }
  private candidates(agentType: string, instanceId: string, all = false) {
    const used = new Set(
      this.dock
        ?.views()
        .filter((binding) => binding.instanceId !== instanceId)
        .map((binding) => binding.window.id),
    );
    const foreground = this.backend?.foreground();
    return (this.backend?.list() ?? [])
      .filter((window) => !used.has(window.id) && (all || matchesDesktop(agentType, window.executable)))
      .sort(
        (a, b) =>
          Number(b.id === foreground) - Number(a.id === foreground) ||
          (this.activity.get(b.id) ?? 0) - (this.activity.get(a.id) ?? 0),
      );
  }
  private setCapture(id: string, state: CaptureStatus) {
    if (this.disposed || !this.agents.has(id)) return;
    this.captures.set(id, state);
    this.publish();
  }
  private async ensureWindow(
    instanceId: string,
    agentType: string,
    launch: boolean,
    waitForReplacement = false,
  ) {
    if (!this.backend || !this.dock || this.pending.has(instanceId) || this.disposed) return;
    const current = this.dock
      .views()
      .find((binding) => binding.instanceId === instanceId && binding.state === "connected");
    if (current) return; // A manual selection takes precedence until it is detached.
    const controller = new AbortController();
    this.pending.set(instanceId, controller);
    const attach = (window: NativeWindow) => {
      controller.signal.throwIfAborted();
      const preference =
        this.dock!.views().find((binding) => binding.instanceId === instanceId)?.preference ??
        desktopMode(agentType);
      this.captures.delete(instanceId);
      this.dock!.attach(instanceId, window.id, preference);
      this.updateLayout();
    };
    try {
      this.setCapture(instanceId, { state: "searching" });
      const found = this.candidates(agentType, instanceId)[0];
      if (found) {
        attach(found);
        return;
      }
      let waitForWindow = waitForReplacement;
      if (launch) {
        const desktop = (await this.catalog()).find((entry) => entry.agentType === agentType);
        controller.signal.throwIfAborted();
        const existing = this.candidates(agentType, instanceId)[0];
        if (existing) {
          attach(existing);
          return;
        }
        if (desktop?.launcher) {
          this.setCapture(instanceId, { state: "launching" });
          await launchDesktop(desktop.launcher);
          waitForWindow = true;
        }
      }
      if (waitForWindow) {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          controller.signal.throwIfAborted();
          const window = this.candidates(agentType, instanceId)[0];
          if (window) {
            attach(window);
            return;
          }
          await delay(225, undefined, { signal: controller.signal });
        }
      }
      this.setCapture(instanceId, { state: "missing" });
    } catch (error) {
      if (!controller.signal.aborted)
        this.setCapture(instanceId, { state: "missing", message: (error as Error).message });
    } finally {
      if (this.pending.get(instanceId) === controller) this.pending.delete(instanceId);
    }
  }

  async request(input: NativeWindowRequest): Promise<NativeWindowsState> {
    if (input.action === "state") return this.state();
    if (input.action === "layout") {
      if ((!input.visible || this.selected !== input.instanceId) && this.foregroundDesktop())
        this.focusHost();
      this.selected = input.instanceId;
      this.enabled = input.visible;
      this.rectangle = input.rectangle ?? null;
      this.updateLayout();
      this.queueShortcuts();
      return this.state();
    }
    if (!this.backend || !this.dock) {
      if (input.action === "list") return { ...this.state(), windows: [] };
      throw new Error(this.error ?? "当前系统无法同步官方窗口。");
    }
    const agent = await this.requireInstance(input.instanceId);
    const id = input.instanceId;
    if (input.action === "capture") {
      void this.ensureWindow(id, agent.agentType, input.launch === true);
      return this.state();
    }
    if (input.action === "cancel_capture") {
      this.pending.get(id)?.abort();
      this.pending.delete(id);
      this.setCapture(id, { state: "missing" });
      return this.state();
    }
    if (input.action === "detach") {
      this.detach(id);
      return this.state();
    }
    if (input.action === "activate" || input.action === "select") {
      const binding = this.dock.views().find((binding) => binding.instanceId === id);
      if (!binding || (input.action === "select" && binding.mode !== "switch_only")) return this.state();
      if (!this.dock.activate(id)) throw new Error("系统未允许聚焦窗口，请从任务栏打开它。");
      return this.state();
    }
    if (input.action === "list")
      return { ...this.state(), windows: this.candidates(agent.agentType, id, input.all) };
    if (input.action === "attach") {
      if (!this.backend.matches(input.window)) throw new Error("窗口已变化，请刷新列表。");
      const actual = this.backend.inspect(input.window.id);
      if (!actual || actual.processId === process.pid) throw new Error("请选择官方 Desktop 窗口。");
      if (!matchesDesktop(agent.agentType, actual.executable) && !input.allowOther)
        throw new Error("所选窗口不属于这个 Desktop。");
      this.pending.get(id)?.abort();
      this.captures.delete(id);
      this.dock.attach(id, actual.id, desktopMode(agent.agentType, input.mode));
      this.updateLayout();
    }
    if (input.action === "mode") {
      this.dock.setMode(id, desktopMode(agent.agentType, input.mode));
      this.updateLayout();
    }
    return this.state();
  }
  detach(id: string) {
    this.pending.get(id)?.abort();
    this.pending.delete(id);
    this.captures.delete(id);
    this.dock?.detach(id);
  }
  private updateLayout(immediate = true) {
    if (!this.dock || this.window.isDestroyed()) return;
    const bounds = this.window.getContentBounds(),
      zoom = this.window.webContents.getZoomFactor();
    const rectangle = this.rectangle;
    if (!this.enabled || !rectangle || !this.window.isVisible() || this.window.isMinimized()) {
      this.dock.layout(this.selected, null, false, immediate);
      return;
    }
    const { x, y, rightInset, bottomInset } = rectangle;
    // Edge insets let native resize events lay out the viewport before the renderer's ResizeObserver runs.
    const width = bounds.width - (x + rightInset) * zoom;
    const height = bounds.height - (y + bottomInset) * zoom;
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < 80 || height < 80) {
      this.dock.layout(this.selected, null, false, immediate);
      return;
    }
    const dip = {
      x: Math.round(bounds.x + x * zoom),
      y: Math.round(bounds.y + y * zoom),
      width: Math.round(width),
      height: Math.round(height),
    };
    this.dock.layout(this.selected, screen.dipToScreenRect(this.window, dip), true, immediate);
  }
  displayChanged() {
    this.updateLayout();
  }
  dispose() {
    if (this.disposed) return;
    this.dock?.dispose();
    this.disposed = true;
    if (this.shortcutUpdate) clearImmediate(this.shortcutUpdate);
    for (const key of this.shortcuts) globalShortcut.unregister(key);
    this.shortcuts.clear();
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const [event, listener] of this.listeners) this.window.removeListener(event as any, listener);
  }
}
