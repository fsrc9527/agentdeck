import { describe, expect, it } from "vitest";
import { fitFloatingBounds } from "../src/geometry.js";

describe("Floating monitor geometry", () => {
  it("keeps an expanded dock within the display work area", () => {
    expect(
      fitFloatingBounds(
        { x: 1800, y: 1000, width: 360, height: 420 },
        { x: 0, y: 0, width: 1920, height: 1080 },
      ),
    ).toEqual({ x: 1552, y: 652, width: 360, height: 420 });
  });
  it("supports a display left of the primary display and snaps nearby edges", () => {
    expect(
      fitFloatingBounds(
        { x: -1900, y: 20, width: 280, height: 52 },
        { x: -1920, y: 0, width: 1920, height: 1080 },
      ),
    ).toEqual({ x: -1912, y: 8, width: 280, height: 52 });
  });
  it("preserves a free position and recovers a position left on a disconnected display", () => {
    const workArea = { x: 0, y: 0, width: 1280, height: 720 };
    expect(fitFloatingBounds({ x: 300, y: 200, width: 280, height: 52 }, workArea)).toEqual({
      x: 300,
      y: 200,
      width: 280,
      height: 52,
    });
    expect(fitFloatingBounds({ x: -2000, y: -900, width: 360, height: 420 }, workArea)).toEqual({
      x: 8,
      y: 8,
      width: 360,
      height: 420,
    });
  });
});
