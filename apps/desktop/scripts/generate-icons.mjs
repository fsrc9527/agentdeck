import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const build = new URL("../build/", import.meta.url);

function encodeIco(images) {
  const table = Buffer.alloc(6 + 16 * icoSizes.length);
  table.writeUInt16LE(1, 2);
  table.writeUInt16LE(icoSizes.length, 4);
  let offset = table.length;
  for (const [index, size] of icoSizes.entries()) {
    const entry = 6 + 16 * index;
    const png = images[index];
    table[entry] = table[entry + 1] = size % 256;
    table.writeUInt16LE(1, entry + 4);
    table.writeUInt16LE(32, entry + 6);
    table.writeUInt32LE(png.length, entry + 8);
    table.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  }
  return Buffer.concat([table, ...images]);
}

const useSystemEdge = process.platform === "win32" && !existsSync(chromium.executablePath());
const browser = await chromium.launch(useSystemEdge ? { channel: "msedge" } : {});
try {
  const page = await browser.newPage();
  const source = readFileSync(new URL("icon.svg", build), "utf8");
  const payload = await page.evaluate(
    async ({ source, sizes }) =>
      Promise.all(
        sizes.map(async (size) => {
          const svg = new DOMParser().parseFromString(source, "image/svg+xml").documentElement;
          svg.setAttribute("width", String(size));
          svg.setAttribute("height", String(size));
          const image = new Image();
          image.src = "data:image/svg+xml," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = size;
          canvas.getContext("2d").drawImage(image, 0, 0);
          return canvas.toDataURL("image/png").split(",")[1];
        }),
      ),
    { source, sizes: [...icoSizes, 512] },
  );
  const pngs = payload.map((base64) => Buffer.from(base64, "base64"));
  writeFileSync(new URL("icon.png", build), pngs.pop());
  writeFileSync(new URL("icon.ico", build), encodeIco(pngs));
} finally {
  await browser.close();
}
