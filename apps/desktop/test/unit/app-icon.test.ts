import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const assets = new URL("../../build/", import.meta.url);
const sizes = [16, 24, 32, 48, 64, 128, 256];
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function expectPng(frame: Buffer, size: number) {
  expect(frame.subarray(0, 8)).toEqual(signature);
  expect(frame.toString("ascii", 12, 16)).toBe("IHDR");
  expect(frame.readUInt32BE(16)).toBe(size);
  expect(frame.readUInt32BE(20)).toBe(size);
  expect(frame[25]).toBe(6); // RGBA
}

describe("AgentDeck application icon", () => {
  it("contains seven PNG frames at Windows icon sizes", () => {
    const icon = readFileSync(new URL("icon.ico", assets));
    expect(icon.readUInt16LE(0)).toBe(0);
    expect(icon.readUInt16LE(2)).toBe(1);
    expect(icon.readUInt16LE(4)).toBe(sizes.length);
    let offset = 6 + 16 * sizes.length;
    for (const [index, size] of sizes.entries()) {
      const entry = 6 + 16 * index;
      expect(icon[entry] || 256).toBe(size);
      expect(icon[entry + 1] || 256).toBe(size);
      expect(icon.readUInt32LE(entry + 12)).toBe(offset);
      const end = offset + icon.readUInt32LE(entry + 8);
      expect(end).toBeLessThanOrEqual(icon.length);
      expectPng(icon.subarray(offset, end), size);
      offset = end;
    }
    expect(offset).toBe(icon.length);
  });

  it("includes the 512 px RGBA PNG", () => {
    expectPng(readFileSync(new URL("icon.png", assets)), 512);
  });
});
