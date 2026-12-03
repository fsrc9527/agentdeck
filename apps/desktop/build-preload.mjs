import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { buildRuntime, nodeBanner } from "../../scripts/build-runtime.mjs";

await mkdir("dist/assets", { recursive: true });
await Promise.all(["icon.ico", "icon.png"].map((file) => copyFile("build/" + file, "dist/assets/" + file)));
await build({
  entryPoints: ["src/preload/index.ts"],
  outfile: "dist/preload/index.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  target: "node22",
});
await build({
  entryPoints: ["src/main/index.ts"],
  outfile: "dist/main/index.js",
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["electron", "koffi"],
  target: "node22",
  banner: nodeBanner,
});
await buildRuntime(resolve("dist/runtime"), "hub");
