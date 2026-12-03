import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
const { values } = parseArgs({
  options: {
    agent: { type: "string" },
    "dock-only": { type: "boolean" },
    "crash-probe": { type: "boolean" },
  },
});
const child = spawn(
  process.execPath,
  [
    require.resolve("@playwright/test/cli"),
    "test",
    values["crash-probe"] ? "native-windows.e2e.ts" : "window-embedding.e2e.ts",
    ...(values["crash-probe"] ? ["-g", "records cross-process crash recovery"] : []),
  ],
  {
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env,
      AGENTDECK_WINDOW_EMBED_MATRIX: "1",
      AGENTDECK_WINDOW_EMBED_CRASH_PROBE: values["crash-probe"] ? "1" : "0",
      AGENTDECK_WINDOW_MATRIX_AGENT: values.agent ?? "",
      AGENTDECK_WINDOW_MATRIX_DOCK_ONLY: values["dock-only"] ? "1" : "0",
    },
  },
);
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
child.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
process.once("SIGINT", () => child.kill("SIGINT"));
process.once("SIGTERM", () => child.kill("SIGTERM"));
