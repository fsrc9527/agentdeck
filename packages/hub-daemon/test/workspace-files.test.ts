import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { WorkspaceFiles } from "../src/mcp/workspace-files.js";

it("updates approved text files and rejects writes through out-of-workspace paths and links", async () => {
  const temporary = realpathSync(tmpdir()),
    directory = mkdtempSync(join(temporary, "agentdeck-workspace-files-"));
  try {
    const root = join(directory, "project"),
      sibling = join(directory, "sibling");
    mkdirSync(root);
    mkdirSync(sibling);
    const files = new WorkspaceFiles(realpathSync(root));
    await files.write("src/hello.txt", "before\n");
    await files.edit("src/hello.txt", "before", "after");
    expect(readFileSync(join(root, "src", "hello.txt"), "utf8")).toBe("after\n");
    await expect(files.write(join(sibling, "outside.txt"), "refused")).rejects.toThrow(/approved workspace/);
    symlinkSync(sibling, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    await expect(files.write("link/outside.txt", "refused")).rejects.toThrow(/approved workspace/);
    expect(existsSync(join(sibling, "outside.txt"))).toBe(false);
    writeFileSync(join(root, "ambiguous.txt"), "same same");
    await expect(files.edit("ambiguous.txt", "same", "new")).rejects.toThrow(/exactly once/);
    expect(readFileSync(join(root, "ambiguous.txt"), "utf8")).toBe("same same");
  } finally {
    expect(dirname(realpathSync(directory))).toBe(temporary);
    rmSync(directory, { recursive: true, force: true });
  }
});
