import { build } from "esbuild";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Compile the actual managed native clients for acceptance scripts, alongside their runtime dependencies. */
export async function nativeControl() {
  const path = resolve("packages/hub-daemon/dist", `native-control-${process.pid}.mjs`);
  const source = [
    'export { JsonRpcProcess } from "./packages/adapters/src/json-rpc.ts";',
    'export { AntigravityClient } from "./packages/adapters/src/antigravity/client.ts";',
    'export { nativeCommandItems, nativeSlashCommands } from "./packages/adapters/src/antigravity/features.ts";',
    'export { publicStepText, nativeToolStep, stepError, turnFailure } from "./packages/adapters/src/antigravity/events.ts";',
    'export { Win32Windows } from "./packages/win-dock/src/windows.ts";',
    'export { readExecutableIcon } from "./packages/win-dock/src/exe-icon.ts";',
    'export { discoverDesktops, launchDesktop } from "./packages/win-dock/src/catalog.ts";',
    'export { startZCodeRuntime, ZCodeAdapter } from "./packages/adapters/src/zcode/index.ts";',
    'export { findWorkBuddy } from "./packages/adapters/src/workbuddy/sidecar.ts";',
    'export { spawnManaged } from "./packages/adapters/src/process.ts";',
    'export { writePrivateFile } from "./packages/hub-daemon/src/private-file.ts";',
    'export { redactPublicText } from "./packages/protocol/src/node.ts";',
  ].join("\n");
  await build({
    stdin: { contents: source, resolveDir: resolve("."), sourcefile: "native-acceptance.ts" },
    outfile: path,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["koffi"],
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
  try {
    return {
      ...(await import(pathToFileURL(path).href)),
      close() {
        rmSync(path, { force: true });
      },
    };
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}
