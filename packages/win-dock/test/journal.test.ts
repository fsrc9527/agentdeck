import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WindowJournal } from "../src/journal.js";
import type { WindowPlacement } from "../src/types.js";

let root: string, directory: string, path: string, journal: WindowJournal;
beforeEach(() => {
  root = realpathSync(tmpdir());
  directory = mkdtempSync(join(root, "agentdeck-window-journal-"));
  path = join(directory, "native-windows.json");
  journal = new WindowJournal(path);
});
afterEach(() => {
  expect(dirname(realpathSync(directory))).toBe(root);
  rmSync(directory, { recursive: true, force: true });
});

function snapshot(id: string, embedded = true): WindowPlacement {
  return {
    window: {
      id,
      processId: 400,
      startedAt: "15400",
      executable: "D:\\fixture.exe",
      title: "Fixture",
      elevated: false,
      visible: true,
      minimized: false,
      bounds: { x: 123, y: 69, width: 500, height: 400 },
    },
    placement: "test placement",
    style: "382664704",
    exStyle: "262400",
    topmost: false,
    embedded,
  };
}

it("round-trips the original geometry, styles and embedded-parent recovery intent", () => {
  const embedded = snapshot("abc");
  const docked = snapshot("def", false);
  journal.save([embedded, docked]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ schema: 2, windows: [embedded, docked] });
  const restore = vi.fn();
  journal.recover({ restore });
  expect(restore.mock.calls).toEqual([[embedded], [docked]]);
  expect(existsSync(path)).toBe(false);
});

it("keeps only snapshots that failed recovery and preserves their parent and style data", () => {
  const embedded = snapshot("abc");
  const docked = snapshot("def", false);
  journal.save([embedded, docked]);
  const restore = vi.fn((window: WindowPlacement) => {
    if (window.embedded) throw new Error("SetParent blocked");
  });
  expect(() => journal.recover({ restore })).toThrow(/无法恢复/);
  expect(restore).toHaveBeenCalledTimes(2);
  expect(JSON.parse(readFileSync(path, "utf8")).windows).toEqual([embedded]);
});

it("validates the entire journal before touching any foreign window", () => {
  const record = { schema: 2, windows: [snapshot("abc"), { ...snapshot("def"), exStyle: "broken" }] };
  writeFileSync(path, JSON.stringify(record));
  const restore = vi.fn();
  expect(() => journal.recover({ restore })).toThrow(/缺少必要信息/);
  expect(restore).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(record);
});
