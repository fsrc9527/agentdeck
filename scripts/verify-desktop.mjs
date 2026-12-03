import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
const { values } = parseArgs({
  options: { scenario: { type: "string", default: "native" }, "new-apps": { type: "boolean" } },
});
const scenarios = {
  native: { file: "desktop-native.e2e.ts", flag: "AGENTDECK_NATIVE_DESKTOP_TEST" },
  windows: { file: "desktop-windows-live.e2e.ts", flag: "AGENTDECK_INSTALLED_WINDOWS_TEST" },
  icons: { file: "desktop-apps-icons-live.e2e.ts", flag: "AGENTDECK_NATIVE_ICONS_TEST" },
  lifecycle: { file: "native-process-lifecycle.e2e.ts", flag: "AGENTDECK_NATIVE_LIFECYCLE_TEST" },
  ime: { file: "native-ime.e2e.ts", flag: "AGENTDECK_MANUAL_IME_TEST" },
};
const scenario = scenarios[values.scenario];
if (!scenario) throw new Error("Choose --scenario native, windows, icons, lifecycle or ime.");
const mode = values.scenario === "windows" && values["new-apps"] ? "workbuddy-zcode" : "1";
const child = spawn(process.execPath, [require.resolve("@playwright/test/cli"), "test", scenario.file], {
  stdio: "inherit",
  windowsHide: true,
  env: { ...process.env, [scenario.flag]: mode },
});
child.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
process.once("SIGINT", () => child.kill("SIGINT"));
process.once("SIGTERM", () => child.kill("SIGTERM"));
