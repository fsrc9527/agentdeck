import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeWindowDock } from "../src/controller.js";
import type {
  NativeDockMode,
  NativeWindow,
  NativeWindowIdentity,
  WindowBackend,
  WindowPlacement,
} from "../src/types.js";
import type { Rectangle } from "../src/geometry.js";

const rectangle = { x: -1100, y: 120, width: 900, height: 700 };
const style = "382664704";
const exStyle = "262400";

class WindowsFixture implements WindowBackend {
  windows = new Map<string, NativeWindow>(
    ["a", "b"].map((id, index) => [
      id,
      {
        id,
        processId: index + 10,
        startedAt: "123",
        executable: "D:\\fixture.exe",
        title: id,
        elevated: false,
        visible: true,
        minimized: false,
        bounds: { x: 50 + index * 100, y: 50, width: 500, height: 400 },
      },
    ]),
  );
  readonly parents = new Map<string, string>();
  readonly styles = new Map<string, { style: string; exStyle: string }>();
  readonly operations: string[] = [];
  readonly restored: WindowPlacement[] = [];
  readonly focused: string[] = [];
  order = ["a", "b", "host"];
  callback?: (id: string, foreground: boolean) => void;
  beforeEmbed?: () => void;
  beforeRestore?: () => void;
  failEmbed = false;
  failRestore = false;
  minimumWidth = 0;
  list() {
    return [...this.windows.values()].map((window) => structuredClone(window));
  }
  inspect(id: string) {
    return this.windows.get(id) ?? null;
  }
  matches(identity: NativeWindowIdentity) {
    const actual = this.windows.get(identity.id);
    return Boolean(
      actual && actual.processId === identity.processId && actual.startedAt === identity.startedAt,
    );
  }
  capture(id: string) {
    return {
      window: structuredClone(this.windows.get(id)!),
      placement: "fixture",
      topmost: false,
      style,
      exStyle,
      embedded: false,
    };
  }
  embed(snapshot: WindowPlacement, host: string, bounds: Rectangle) {
    this.beforeEmbed?.();
    const window = snapshot.window;
    this.operations.push("embed:" + window.id);
    this.parents.set(window.id, host);
    this.styles.set(window.id, { style: "1140850688", exStyle: "0" });
    if (this.failEmbed) throw new Error("SetParent was rejected after styling");
    this.layoutEmbedded(window, host, bounds);
  }
  layoutEmbedded(identity: NativeWindowIdentity, host: string, bounds: Rectangle) {
    expect(this.parents.get(identity.id)).toBe(host);
    this.operations.push("embedded layout:" + identity.id);
    this.position(identity.id, bounds);
  }
  dock(identity: NativeWindowIdentity, host: string, bounds: Rectangle) {
    expect(this.parents.has(identity.id)).toBe(false);
    this.operations.push("dock:" + identity.id);
    this.order = this.order.filter((id) => id !== identity.id);
    this.order.splice(this.order.indexOf(host), 0, identity.id);
    this.position(identity.id, bounds);
  }
  isDocked(identity: NativeWindowIdentity, host: string) {
    return this.order[this.order.indexOf(host) - 1] === identity.id;
  }
  private position(id: string, bounds: Rectangle) {
    const window = this.windows.get(id)!;
    window.visible = true;
    window.bounds = { ...bounds, width: Math.max(bounds.width, this.minimumWidth) };
    this.callback?.(id, false);
  }
  frame(identity: NativeWindowIdentity) {
    return this.matches(identity) ? this.windows.get(identity.id)!.bounds : null;
  }
  isVisible(id: string) {
    return Boolean(this.windows.get(id)?.visible);
  }
  hide(identity: NativeWindowIdentity) {
    this.operations.push("hide:" + identity.id);
    this.windows.get(identity.id)!.visible = false;
  }
  restore(snapshot: WindowPlacement) {
    if (!this.matches(snapshot.window)) return;
    if (this.failRestore) throw new Error("The window is not responding");
    this.beforeRestore?.();
    const id = snapshot.window.id;
    if (snapshot.embedded) this.parents.delete(id);
    this.styles.set(id, { style: snapshot.style, exStyle: snapshot.exStyle });
    this.windows.set(id, structuredClone(snapshot.window));
    this.restored.push(snapshot);
  }
  focus(identity: NativeWindowIdentity) {
    this.focused.push(identity.id);
    return true;
  }
  watch(listener: (id: string, foreground: boolean) => void) {
    this.callback = listener;
    return () => {
      this.callback = undefined;
    };
  }
}

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers();
  const backend = new WindowsFixture();
  let snapshots: WindowPlacement[] = [];
  const dock = new NativeWindowDock(
    backend,
    "host",
    {
      save(value) {
        snapshots = structuredClone(value);
      },
    },
    vi.fn(),
  );
  disposers.push(() => dock.dispose());
  return {
    backend,
    dock,
    get snapshots() {
      return snapshots;
    },
    tick: () => vi.advanceTimersByTime(160),
  };
}

describe("Native window lifecycle", () => {
  it.each<NativeDockMode>(["embedded", "docked"])(
    "switches twenty times in %s mode and restores its original placements",
    (mode) => {
      const f = fixture();
      const original = f.backend.list();
      f.dock.attach("first", "a", mode);
      f.dock.attach("second", "b", mode);
      for (let index = 0; index < 20; index++) {
        const active = index % 2 === 0 ? "a" : "b";
        const inactive = active === "a" ? "b" : "a";
        f.dock.layout(active === "a" ? "first" : "second", rectangle, true);
        expect(f.backend.inspect(active)).toMatchObject({ visible: true, bounds: rectangle });
        expect(f.backend.isVisible(inactive)).toBe(false);
      }
      expect(f.backend.focused).toEqual([]);
      f.dock.dispose();
      expect(f.backend.list()).toEqual(original);
      expect(f.backend.parents.size).toBe(0);
      expect(f.snapshots).toEqual([]);
    },
  );

  it("records original styles and the embedding intent before reparenting", () => {
    const f = fixture();
    f.dock.attach("first", "a", "embedded");
    expect(f.snapshots[0]).toMatchObject({ style, exStyle, embedded: false });
    f.backend.beforeEmbed = () => {
      expect(f.snapshots[0]).toMatchObject({ style, exStyle, embedded: true });
      expect(f.backend.parents.has("a")).toBe(false);
    };
    f.dock.layout("first", rectangle, true);
    expect(f.backend.parents.get("a")).toBe("host");
    expect(f.backend.styles.get("a")).not.toEqual({ style, exStyle });
    const resized = { ...rectangle, width: 1080 };
    f.dock.layout("first", resized, true);
    expect(f.backend.inspect("a")?.bounds).toEqual(resized);
    f.dock.layout("first", null, false);
    expect(f.backend.isVisible("a")).toBe(false);
    expect(f.backend.parents.get("a")).toBe("host");
    f.dock.layout("first", resized, true);
    expect(f.backend.isVisible("a")).toBe(true);
    f.dock.setMode("first", "switch_only");
    expect(f.backend.parents.has("a")).toBe(false);
    expect(f.backend.styles.get("a")).toEqual({ style, exStyle });
    expect(f.backend.restored[0]?.embedded).toBe(true);
  });

  it("restores partial embedding changes before falling back to docking", () => {
    const f = fixture();
    f.backend.failEmbed = true;
    f.dock.attach("first", "a", "embedded");
    f.dock.layout("first", rectangle, true);
    expect(f.dock.views()[0]).toMatchObject({ mode: "docked", preference: "embedded" });
    expect(f.backend.operations).toEqual(["embed:a", "dock:a"]);
    expect(f.backend.restored[0]).toMatchObject({ style, exStyle, embedded: true });
    expect(f.backend.parents.size).toBe(0);
    expect(f.snapshots[0]?.embedded).toBe(false);
    expect(f.backend.inspect("a")).toMatchObject({ visible: true, bounds: rectangle });
  });

  it("keeps docked content visible below external foreground windows and above its host", () => {
    const f = fixture();
    f.dock.attach("first", "a", "docked");
    f.dock.layout("first", rectangle, true);
    f.backend.order = ["external", "b", "host", "a"];
    f.backend.callback!("external", true);
    f.tick();
    expect(f.backend.order).toEqual(["external", "b", "a", "host"]);
    expect(f.backend.isVisible("a")).toBe(true);
    expect(f.backend.operations).not.toContain("hide:a");
    expect(f.backend.focused).toEqual([]);

    f.dock.layout("first", null, false);
    expect(f.backend.isVisible("a")).toBe(false);
    f.dock.layout("first", rectangle, true);
    expect(f.backend.isVisible("a")).toBe(true);
  });

  it("repairs late visibility changes from the previous selection", () => {
    const f = fixture();
    f.dock.attach("first", "a", "docked");
    f.dock.attach("second", "b", "docked");
    f.dock.layout("second", rectangle, true);
    f.tick();
    f.backend.windows.get("a")!.visible = true;
    f.backend.callback!("a", false);
    f.backend.windows.get("b")!.visible = false;
    f.backend.callback!("b", false);
    f.tick();
    expect(f.backend.isVisible("a")).toBe(false);
    expect(f.backend.isVisible("b")).toBe(true);
  });

  it("only switches to elevated windows and preserves the independent position on reattachment", () => {
    const f = fixture();
    f.backend.windows.get("a")!.elevated = true;
    f.dock.attach("first", "a", "embedded");
    f.dock.layout("first", rectangle, true);
    expect(f.dock.views()[0]?.mode).toBe("switch_only");
    expect(f.snapshots).toEqual([]);
    f.dock.attach("second", "b", "switch_only");
    f.backend.windows.get("b")!.bounds.x = 777;
    f.dock.layout("second", rectangle, true);
    expect(f.backend.operations).toEqual([]);
    f.dock.setMode("second", "docked");
    f.dock.detach("second");
    expect(f.backend.inspect("b")?.bounds.x).toBe(777);
    f.dock.activate("first");
    expect(f.backend.focused).toEqual(["a"]);
  });

  it("bounds fitting retries and offers a fresh attempt after the viewport grows", () => {
    const f = fixture();
    f.backend.minimumWidth = 1200;
    f.dock.attach("first", "a", "embedded");
    f.dock.layout("first", rectangle, true);
    vi.advanceTimersByTime(1200);
    expect(f.dock.views()[0]).toMatchObject({ mode: "docked", preference: "embedded", state: "unavailable" });
    expect(f.backend.operations.filter((call) => call === "dock:a")).toHaveLength(3);
    expect(f.backend.parents.size).toBe(0);
    f.backend.minimumWidth = 0;
    f.dock.setMode("first", "embedded");
    expect(f.dock.views()[0]).toMatchObject({ mode: "embedded", state: "connected" });
    expect(f.backend.inspect("a")?.bounds).toEqual(rectangle);
  });

  it("rejects duplicate bindings and never touches a reused HWND", () => {
    const f = fixture();
    f.dock.attach("first", "a", "embedded");
    expect(() => f.dock.attach("second", "a", "docked")).toThrow(/另一个/);
    f.dock.layout("first", rectangle, true);
    f.backend.windows.get("a")!.startedAt = "new-process";
    f.dock.refresh(true);
    expect(f.dock.views()[0]?.state).toBe("unavailable");
    f.dock.detach("first");
    expect(f.backend.restored).toEqual([]);
  });

  it("retains the binding and journal when synchronous restoration fails", () => {
    const f = fixture();
    f.dock.attach("first", "a", "embedded");
    f.dock.layout("first", rectangle, true);
    f.backend.failRestore = true;
    expect(() => f.dock.dispose()).toThrow(/not responding/);
    expect(f.snapshots[0]?.embedded).toBe(true);
    expect(f.backend.parents.get("a")).toBe("host");
    f.backend.failRestore = false;
    f.dock.dispose();
    expect(f.backend.parents.has("a")).toBe(false);
    expect(f.snapshots).toEqual([]);
  });

  it("ignores a reentrant host layout notification while restoring a Desktop", () => {
    const f = fixture();
    f.dock.attach("first", "a", "docked");
    f.dock.layout("first", rectangle, true);
    f.backend.beforeRestore = () => f.dock.layout("first", { ...rectangle, width: 825 }, true);
    f.dock.detach("first");
    expect(f.backend.operations).toEqual(["dock:a"]);
    expect(f.backend.inspect("a")?.bounds.width).toBe(500);
  });

  it("never changes a foreign window if writing the recovery journal fails", () => {
    const f = fixture();
    const rejected = new NativeWindowDock(
      f.backend,
      "host",
      {
        save() {
          throw new Error("disk unavailable");
        },
      },
      vi.fn(),
    );
    expect(() => rejected.attach("first", "a", "embedded")).toThrow("disk unavailable");
    expect(rejected.views()).toEqual([]);
    expect(f.backend.operations).toEqual([]);
    rejected.dispose();
  });
});
