import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../", import.meta.url));
export const nodeBanner = {
  js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
};

export function buildRuntime(outdir, hub = "main") {
  return build({
    absWorkingDir: workspace,
    entryPoints: {
      [hub]: "packages/hub-daemon/src/main.ts",
      "agent-hub-mcp": "packages/mcp-shim/src/agent-hub-mcp.ts",
      "agentdeck-files-mcp": "packages/hub-daemon/src/mcp/agentdeck-files-mcp.ts",
    },
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["koffi", "@anthropic-ai/claude-agent-sdk", "@qodercn-ai/qodercn-agent-sdk"],
    mainFields: ["module", "main"],
    banner: nodeBanner,
  });
}
