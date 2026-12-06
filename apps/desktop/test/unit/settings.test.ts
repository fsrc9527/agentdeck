import { expect, it } from "vitest";
import {
  normalizeSettings,
  panelBounds,
  readPanelBounds,
  roundedPanelShape,
} from "../../src/main/settings.js";

it("uses a pinned floating panel and preserves a saved pin and theme preference", () => {
  expect(normalizeSettings(null)).toEqual({ theme: "system", alwaysOnTop: true, panelMode: "expanded" });
  expect(normalizeSettings({ theme: "invalid", autoLaunchDesktop: true, alwaysOnTop: false })).toEqual({
    theme: "system",
    alwaysOnTop: false,
    panelMode: "expanded",
  });
  expect(normalizeSettings({ theme: "dark", alwaysOnTop: false, panelMode: "collapsed" })).toEqual({
    theme: "dark",
    alwaysOnTop: false,
    panelMode: "collapsed",
  });
});

it("retains a right-edge anchor and the expanded size across both modes", () => {
  const screen = { x: 0, y: 0, width: 1536, height: 832 };
  const expanded = { x: 980, y: 40, width: 510, height: 560 };
  const collapsed = panelBounds(screen, undefined, "collapsed", expanded);
  expect(collapsed).toEqual({ x: 1236, y: 40, width: 254, height: 54 });
  expect(panelBounds(screen, expanded, "expanded", collapsed)).toEqual(expanded);
  const atBottom = { ...collapsed, y: 778 };
  const above = panelBounds(screen, expanded, "expanded", atBottom);
  expect(above).toEqual({ ...expanded, y: 272 });
  expect(panelBounds(screen, undefined, "collapsed", above)).toEqual(atBottom);
  const atLeft = { ...collapsed, x: 12 };
  expect(panelBounds(screen, expanded, "expanded", atLeft)).toEqual({ ...expanded, x: 12 });
});

it("leaves the corners outside the rounded shape and covers all four edges at their centers", () => {
  const region = roundedPanelShape(254, 54, "collapsed");
  const covers = (x: number, y: number) =>
    region.some((part) => x >= part.x && x < part.x + part.width && y >= part.y && y < part.y + part.height);
  expect(covers(0, 0)).toBe(false);
  expect(covers(253, 53)).toBe(false);
  for (const [x, y] of [
    [0, 27],
    [253, 27],
    [127, 0],
    [127, 53],
  ] as const)
    expect(covers(x, y)).toBe(true);
});

it("places the panel inside the current display when a saved monitor is gone", () => {
  const screen = { x: -1440, y: 0, width: 1440, height: 780 };
  expect(panelBounds(screen)).toEqual({ x: -450, y: 24, width: 430, height: 520 });
  expect(panelBounds(screen, { x: 1600, y: 300, width: 430, height: 610 })).toEqual({
    x: -430,
    y: 170,
    width: 430,
    height: 610,
  });
  expect(readPanelBounds({ x: 1, y: 1, width: -1, height: 560 })).toBeUndefined();
});
