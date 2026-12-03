import type { Rectangle } from "./geometry.js";
export type { Rectangle } from "./geometry.js";

export const nativeDockModes = ["embedded", "docked", "switch_only"] as const;
export type NativeDockMode = (typeof nativeDockModes)[number];
export interface NativeWindowIdentity {
  id: string;
  processId: number;
  startedAt: string;
  executable: string;
}
export interface NativeWindow extends NativeWindowIdentity {
  title: string;
  elevated: boolean;
  visible: boolean;
  minimized: boolean;
  bounds: Rectangle;
}
export interface WindowPlacement {
  window: NativeWindow;
  placement: string;
  topmost: boolean;
  style: string;
  exStyle: string;
  embedded: boolean;
}
export interface NativeDockView {
  instanceId: string;
  window: NativeWindow;
  preference: NativeDockMode;
  mode: NativeDockMode;
  state: "connected" | "unavailable";
  message?: string;
}
export interface WindowBackend {
  list(): NativeWindow[];
  inspect(id: string): NativeWindow | null;
  matches(identity: NativeWindowIdentity): boolean;
  capture(id: string): WindowPlacement;
  embed(snapshot: WindowPlacement, hostId: string, rectangle: Rectangle): void;
  layoutEmbedded(identity: NativeWindowIdentity, hostId: string, rectangle: Rectangle): void;
  dock(identity: NativeWindowIdentity, hostId: string, rectangle: Rectangle): void;
  isDocked(identity: NativeWindowIdentity, hostId: string): boolean;
  frame(identity: NativeWindowIdentity): Rectangle | null;
  isVisible(id: string): boolean;
  hide(identity: NativeWindowIdentity): void;
  restore(placement: WindowPlacement): void;
  focus(identity: NativeWindowIdentity): boolean;
  watch(listener: (id: string, foreground: boolean) => void): () => void;
}
