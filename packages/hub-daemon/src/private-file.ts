import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const renameWait = new Int32Array(new SharedArrayBuffer(4));
function replaceFile(temporary: string, target: string) {
  // A native client or scanner can hold a Windows sharing lock briefly.
  // Keep the same staged file and retry the atomic replacement.
  const retry = [25, 75, 150];
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, target);
      return;
    } catch (error) {
      const delay = retry[attempt];
      if (
        process.platform !== "win32" ||
        delay === undefined ||
        !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")
      )
        throw error;
      Atomics.wait(renameWait, 0, 0, delay);
    }
  }
}

/** Apply the private ACL while the temporary file is still empty, then atomically replace the target. */
export function writePrivateFile(path: string, text: string) {
  const target = resolve(path),
    parent = dirname(target),
    temporary = target + "." + randomUUID() + ".tmp";
  mkdirSync(parent, { recursive: true });
  try {
    writeFileSync(temporary, "", { mode: 0o600, flag: "wx" });
    if (process.platform === "win32")
      execFileSync(
        "icacls.exe",
        [temporary, "/inheritance:r", "/grant:r", `${process.env.USERDOMAIN}\\${process.env.USERNAME}:(F)`],
        { windowsHide: true, stdio: "ignore" },
      );
    writeFileSync(temporary, text, { mode: 0o600 });
    replaceFile(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}
