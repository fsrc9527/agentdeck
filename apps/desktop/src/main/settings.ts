import type { DesktopSettings, PanelMode } from "../preload/types.js";
import type { Rectangle } from "electron";

const compactSize = { width: 254, height: 54 };
const expandedMinimum = { width: 350, height: 380 };

export function panelMinimum(mode: PanelMode, work: Rectangle) {
  const minimum = mode === "collapsed" ? compactSize : expandedMinimum;
  return { width: Math.min(work.width, minimum.width), height: Math.min(work.height, minimum.height) };
}

export function normalizeSettings(value: unknown): DesktopSettings {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    theme: ["system", "light", "dark"].includes(String(input.theme))
      ? (input.theme as DesktopSettings["theme"])
      : "system",
    alwaysOnTop: typeof input.alwaysOnTop === "boolean" ? input.alwaysOnTop : true,
    panelMode: input.panelMode === "collapsed" ? "collapsed" : "expanded",
  };
}

export function readPanelBounds(value: unknown): Rectangle | undefined {
  if (!value || typeof value !== "object") return;
  const { x, y, width, height } = value as Rectangle;
  if ([x, y, width, height].every(Number.isSafeInteger) && width > 0 && height > 0)
    return { x, y, width, height };
}

export function panelBounds(
  work: Rectangle,
  saved?: Rectangle,
  mode: PanelMode = "expanded",
  anchor?: Rectangle,
): Rectangle {
  const minimum = panelMinimum(mode, work);
  const width =
    mode === "collapsed" ? minimum.width : Math.min(work.width, Math.max(minimum.width, saved?.width ?? 430));
  const height =
    mode === "collapsed"
      ? minimum.height
      : Math.min(work.height, Math.max(minimum.height, saved?.height ?? 520));
  let x = saved?.x ?? work.x + work.width - width - 20;
  let y = saved?.y ?? work.y + 24;
  if (anchor) {
    const right = anchor.x + anchor.width;
    const bottom = anchor.y + anchor.height;
    x = work.x + work.width - right <= anchor.x - work.x ? right - width : anchor.x;
    y = work.y + work.height - bottom <= anchor.y - work.y ? bottom - height : anchor.y;
  }
  return {
    x: Math.max(work.x, Math.min(work.x + work.width - width, x)),
    y: Math.max(work.y, Math.min(work.y + work.height - height, y)),
    width,
    height,
  };
}

export function roundedPanelShape(width: number, height: number, mode: PanelMode): Rectangle[] {
  const radius = Math.min(mode === "collapsed" ? 22 : 17, Math.floor(Math.min(width, height) / 2));
  const region: Rectangle[] = [{ x: 0, y: radius, width, height: height - radius * 2 }];
  for (let row = 0; row < radius; row++) {
    const offset = radius - row - 0.5;
    const inset = Math.max(0, Math.ceil(radius - Math.sqrt(radius ** 2 - offset ** 2) - 0.5));
    const strip = { x: inset, width: width - inset * 2, height: 1 };
    region.push({ ...strip, y: row }, { ...strip, y: height - row - 1 });
  }
  return region.filter((part) => part.width > 0 && part.height > 0);
}
