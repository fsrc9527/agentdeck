import type { Rectangle } from "./geometry.js";
import type { NativeDockMode, NativeDockView, WindowBackend, WindowPlacement } from "./types.js";

interface Binding {
  original: WindowPlacement;
  view: NativeDockView;
  modified: boolean;
  hidden: boolean;
  embedded: boolean;
  target?: Rectangle;
}

export interface DockJournal {
  save(snapshots: WindowPlacement[]): void;
}

const fits = (one: Rectangle, two: Rectangle) =>
  Math.abs(one.x - two.x) <= 2 &&
  Math.abs(one.y - two.y) <= 2 &&
  Math.abs(one.width - two.width) <= 2 &&
  Math.abs(one.height - two.height) <= 2;

export class NativeWindowDock {
  private readonly bindings = new Map<string, Binding>();
  private readonly restoring = new Set<Binding>();
  private selected: string | null = null;
  private target: Rectangle | null = null;
  private visible = false;
  private pending?: NodeJS.Immediate;
  private verification?: { binding: Binding; target: Rectangle; timer: ReturnType<typeof setTimeout> };
  private reanchor = false;
  private readonly unwatch;
  private disposed = false;

  constructor(
    readonly backend: WindowBackend,
    private readonly hostWindowId: string,
    private readonly journal: DockJournal,
    private readonly changed: () => void,
    onForeground?: (id: string) => void,
  ) {
    this.unwatch = backend.watch((id, foreground) => {
      if (foreground) {
        onForeground?.(id);
        this.reanchor = true;
      }
      if (
        foreground ||
        id === this.hostWindowId ||
        [...this.bindings.values()].some((binding) => binding.original.window.id === id)
      ) {
        this.refresh();
      }
    });
  }

  views() {
    return [...this.bindings.values()].map((binding) => ({ ...binding.view }));
  }

  private snapshot(binding: Binding): WindowPlacement {
    return { ...binding.original, embedded: binding.embedded };
  }

  private save() {
    this.journal.save(
      [...this.bindings.values()]
        .filter((binding) => binding.view.mode !== "switch_only" || binding.modified)
        .map((binding) => this.snapshot(binding)),
    );
  }

  private restore(binding: Binding) {
    this.cancelVerification(binding);
    if (binding.modified) {
      this.restoring.add(binding);
      try {
        this.backend.restore(this.snapshot(binding));
      } finally {
        this.restoring.delete(binding);
      }
    }
    binding.modified = false;
    binding.hidden = false;
    binding.embedded = false;
    binding.target = undefined;
  }

  private view(instanceId: string, original: WindowPlacement, preference: NativeDockMode): NativeDockView {
    return {
      instanceId,
      window: original.window,
      preference,
      mode: original.window.elevated ? "switch_only" : preference,
      state: "connected",
      ...(original.window.elevated ? { message: "目标窗口的权限较高，已使用独立窗口。" } : {}),
    };
  }

  attach(instanceId: string, id: string, preference: NativeDockMode) {
    if (this.disposed) throw new Error("窗口托管已停止。");
    if (
      [...this.bindings.entries()].some(
        ([owner, binding]) => owner !== instanceId && binding.original.window.id === id,
      )
    ) {
      throw new Error("这个窗口已连接到另一个 Agent 实例。");
    }
    if (this.bindings.get(instanceId)?.original.window.id === id) {
      this.setMode(instanceId, preference);
      return;
    }

    const original = this.backend.capture(id);
    this.detach(instanceId);
    this.bindings.set(instanceId, {
      original,
      modified: false,
      hidden: false,
      embedded: false,
      view: this.view(instanceId, original, preference),
    });
    try {
      this.save();
    } catch (error) {
      this.bindings.delete(instanceId);
      throw error;
    }
    this.changed();
    this.refresh();
  }

  detach(instanceId: string) {
    const binding = this.bindings.get(instanceId);
    if (!binding) return;
    this.restore(binding);
    this.bindings.delete(instanceId);
    this.save();
    this.changed();
  }

  setMode(instanceId: string, preference: NativeDockMode) {
    const binding = this.bindings.get(instanceId);
    if (!binding) throw new Error("请先连接一个窗口。");
    this.restore(binding);
    const previous = binding.view;
    const original = this.backend.capture(binding.original.window.id);
    binding.original = original;
    binding.view = this.view(instanceId, original, preference);
    try {
      this.save();
    } catch (error) {
      binding.view = previous;
      throw error;
    }
    this.changed();
    this.refresh(true);
  }

  layout(instanceId: string | null, rectangle: Rectangle | null, visible: boolean, immediate = true) {
    this.selected = instanceId;
    this.target = rectangle;
    this.visible = visible;
    this.refresh(immediate);
  }

  activate(instanceId: string) {
    const binding = this.bindings.get(instanceId);
    return Boolean(binding && this.backend.focus(binding.original.window));
  }

  refresh(immediate = false) {
    if (this.disposed) return;
    if (immediate) {
      clearImmediate(this.pending);
      this.pending = undefined;
      this.synchronize();
    } else {
      this.pending ??= setImmediate(() => {
        this.pending = undefined;
        this.synchronize();
      });
    }
  }

  private cancelVerification(binding?: Binding) {
    if (!this.verification || (binding && this.verification.binding !== binding)) return;
    clearTimeout(this.verification.timer);
    this.verification = undefined;
  }

  private placementFailed(binding: Binding, target: Rectangle | null, reason: string) {
    const tryDock = Boolean(target && binding.view.mode === "embedded");
    try {
      this.restore(binding);
      binding.view = {
        ...binding.view,
        ...(tryDock
          ? { mode: "docked", message: "内嵌不可用，已贴合窗口。 " + reason }
          : {
              state: "unavailable",
              message: reason,
            }),
      };
      this.save();
    } catch (error) {
      binding.view = {
        ...binding.view,
        state: "unavailable",
        message: reason + " 窗口恢复记录已保留。 " + (error as Error).message,
      };
    }
    this.changed();
    if (tryDock && binding.view.state === "connected") this.place(binding, target!);
  }

  private place(binding: Binding, target: Rectangle, attempt = 1) {
    const window = binding.original.window;
    try {
      if (binding.view.mode === "docked") {
        binding.modified = true;
        this.backend.dock(window, this.hostWindowId, target);
      } else if (binding.embedded) {
        this.backend.layoutEmbedded(window, this.hostWindowId, target);
      } else {
        // Persist the reparenting intent before modifying foreign window styles.
        binding.embedded = true;
        try {
          this.save();
        } catch (error) {
          binding.embedded = false;
          throw error;
        }
        binding.modified = true;
        this.backend.embed(this.snapshot(binding), this.hostWindowId, target);
      }
      binding.target = target;
      binding.hidden = false;
    } catch (error) {
      this.placementFailed(binding, target, (error as Error).message);
      return;
    }

    this.cancelVerification();
    const timer = setTimeout(() => {
      this.verification = undefined;
      if (
        this.disposed ||
        this.bindings.get(this.selected ?? "") !== binding ||
        !this.visible ||
        !this.target ||
        !fits(this.target, target) ||
        binding.hidden
      )
        return;

      try {
        const actual = this.backend.frame(window);
        const inPosition = binding.view.mode !== "docked" || this.backend.isDocked(window, this.hostWindowId);
        if (!actual || (fits(actual, target) && inPosition && this.backend.isVisible(window.id))) return;
        // Restoring a native window may change its invisible DWM frame insets.
        if (attempt < 3) this.place(binding, this.target, attempt + 1);
        else this.placementFailed(binding, target, "窗口无法适配当前视口，可扩大容器后重试。");
      } catch (error) {
        this.placementFailed(binding, target, (error as Error).message);
      }
    }, 140);
    this.verification = { binding, target, timer };
  }

  private synchronize() {
    const reanchor = this.reanchor;
    this.reanchor = false;
    for (const [instanceId, binding] of this.bindings) {
      if (this.restoring.has(binding)) continue;
      const window = binding.original.window;
      if (!this.backend.matches(window)) {
        if (binding.view.state !== "unavailable") {
          this.cancelVerification(binding);
          binding.view = { ...binding.view, state: "unavailable", message: "窗口已关闭，请重新连接。" };
          this.changed();
        }
        continue;
      }
      if (binding.view.mode === "switch_only" || binding.view.state === "unavailable") continue;
      try {
        const actuallyVisible = this.backend.isVisible(window.id);
        if (instanceId !== this.selected || !this.visible || !this.target) {
          this.cancelVerification(binding);
          if (!binding.hidden || actuallyVisible) {
            binding.modified = true;
            this.backend.hide(window);
            binding.hidden = true;
          }
          continue;
        }

        const targetChanged = !binding.target || !fits(binding.target, this.target);
        const awaiting =
          this.verification?.binding === binding && fits(this.verification.target, this.target);
        if (awaiting && !binding.hidden && !reanchor && !targetChanged) continue;
        const actual = this.backend.frame(window);
        if (
          targetChanged ||
          binding.hidden ||
          !actuallyVisible ||
          !actual ||
          !fits(actual, this.target) ||
          (binding.view.mode === "docked" && !this.backend.isDocked(window, this.hostWindowId))
        ) {
          this.place(binding, this.target);
        }
      } catch (error) {
        this.placementFailed(binding, null, (error as Error).message);
      }
    }
  }

  closeMissing(openIds: Set<string>) {
    for (const id of this.bindings.keys()) if (!openIds.has(id)) this.detach(id);
  }

  dispose() {
    if (this.disposed) return;
    clearImmediate(this.pending);
    this.pending = undefined;
    this.cancelVerification();
    const errors: unknown[] = [];
    for (const id of [...this.bindings.keys()]) {
      try {
        this.detach(id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
    this.disposed = true;
    this.unwatch();
  }
}
