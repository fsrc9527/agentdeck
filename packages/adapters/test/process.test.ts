import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { spawnManaged } from "../src/process.js";

describe("Managed process lifetime", () => {
  it.skipIf(process.platform !== "win32")(
    "closes an entire Windows job including a spawned grandchild",
    async () => {
      const code = [
        'const {spawn}=require("node:child_process");',
        'const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",windowsHide:true});',
        "console.log(child.pid);",
        "setInterval(()=>{},1000);",
      ].join("\n");
      const managed = spawnManaged(process.execPath, ["-e", code], process.cwd(), process.env);
      managed.child.once("error", () => {});
      managed.child.stderr.resume();
      let grandchild: number | undefined;
      try {
        const output = await once(managed.child.stdout, "data");
        grandchild = Number(String(output[0]).trim());
        expect(grandchild).toBeGreaterThan(0);
        expect(() => process.kill(grandchild!, 0)).not.toThrow();
        await managed.kill();
        await expect
          .poll(() => {
            try {
              process.kill(grandchild!, 0);
              return false;
            } catch {
              return true;
            }
          })
          .toBe(true);
        expect(managed.child.exitCode).not.toBeNull();
      } finally {
        await managed.kill();
      }
    },
  );
});
