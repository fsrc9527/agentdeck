import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDesktopIconUrl } from "../preload/desktop-icon.js";

interface Dimensions {
  width: number;
  height: number;
}
interface IconImage {
  isEmpty(): boolean;
  getSize(): Dimensions;
  resize(options: Partial<Dimensions> & { quality: "best" }): IconImage;
  toDataURL(): string;
}
type Source = "msix-asset" | "exe-resource" | "exe-icon" | "companion-image";
export interface DesktopIconEvidence {
  source: Source;
  path: string;
  sourceSize: Dimensions;
  outputSize: Dimensions;
}
type Icon = DesktopIconEvidence & { url: string };
interface IconPaths {
  packageDirectory?: string;
  executablePath?: string;
}

const packageAssets = [
  /^square.*\.targetsize-256_altform-unplated\.png$/i,
  /^square.*\.targetsize-96_altform-unplated\.png$/i,
  /^square.*\.targetsize-48_altform-unplated\.png$/i,
  /^Square150x150Logo\.scale-200\.png$/i,
  /^Square44x44Logo\.scale-200\.png$/i,
  /^Square150x150Logo\.png$/i,
  /^Square44x44Logo\.png$/i,
];

export class DesktopIcons {
  private readonly icons = new Map<string, string>();
  private readonly pending = new Map<string, Promise<string | undefined>>();
  constructor(
    private readonly loadPng: (path: string) => IconImage,
    private readonly loadExe: (path: string) => Promise<IconImage>,
    private readonly onLoad: (agentType: string, evidence: DesktopIconEvidence) => void = () => {},
    private readonly loadExeResource?: (path: string) => IconImage | undefined,
  ) {}

  has(agentType: string) {
    return this.icons.has(agentType);
  }
  snapshot() {
    return Object.fromEntries(this.icons);
  }

  async load(agentType: string, paths: IconPaths) {
    const cached = this.icons.get(agentType);
    if (cached || (!paths.packageDirectory && !paths.executablePath)) return cached;
    const key = JSON.stringify([agentType, paths.packageDirectory, paths.executablePath]);
    let loading = this.pending.get(key);
    if (!loading) {
      loading = this.extract(paths)
        .then((icon) => {
          const existing = this.icons.get(agentType);
          if (existing || !icon) return existing;
          const { url, ...evidence } = icon;
          this.icons.set(agentType, url);
          this.onLoad(agentType, evidence);
          return url;
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, loading);
    }
    return loading;
  }

  private normalize(image: IconImage, source: Source, path: string): Icon | undefined {
    if (image.isEmpty()) return;
    const sourceSize = image.getSize();
    if (sourceSize.width < 1 || sourceSize.height < 1) return;
    if (source === "msix-asset" && sourceSize.width !== sourceSize.height) return;
    const size = sourceSize.width >= sourceSize.height ? { width: 64 } : { height: 64 };
    const result = image.resize({ ...size, quality: "best" });
    if (result.isEmpty()) return;
    const url = result.toDataURL();
    if (isDesktopIconUrl(url)) return { url, source, path, sourceSize, outputSize: result.getSize() };
  }

  private file(path: string, source: "msix-asset" | "companion-image") {
    try {
      return this.normalize(this.loadPng(path), source, path);
    } catch {
      return undefined;
    }
  }

  private async extract({ packageDirectory, executablePath }: IconPaths): Promise<Icon | undefined> {
    if (packageDirectory) {
      const folder = join(packageDirectory, "assets");
      const entries = await readdir(folder).catch(() => []);
      for (const preferred of packageAssets) {
        for (const name of entries.filter((entry) => preferred.test(entry))) {
          const icon = this.file(join(folder, name), "msix-asset");
          if (icon) return icon;
        }
      }
    }
    if (!executablePath) return;
    try {
      const resource = this.loadExeResource?.(executablePath);
      const icon = resource && this.normalize(resource, "exe-resource", executablePath);
      if (icon) return icon;
    } catch {
      /* Windows may lack a directly readable executable icon. */
    }
    const directory = dirname(executablePath);
    for (const candidate of [
      join(directory, "resources", "icon_windows.png"),
      join(directory, "resources", "icon.png"),
      join(directory, "resources", "app-icon.ico"),
      join(directory, "Assets", "Square44x44Logo.targetsize-256_altform-unplated.png"),
    ]) {
      const icon = this.file(candidate, "companion-image");
      if (icon) return icon;
    }
    try {
      return this.normalize(await this.loadExe(executablePath), "exe-icon", executablePath);
    } catch {
      return undefined;
    }
  }
}
