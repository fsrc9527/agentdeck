import { app, nativeImage } from "electron";
import { DesktopWindows, readExecutableIcon } from "@agentdeck/windows";
import { discoverDesktops, launchDesktop, matchesDesktop } from "@agentdeck/windows/catalog";
import type { DesktopInstallation } from "../preload/types.js";
import { DesktopIcons } from "./desktop-icons.js";

export class DesktopApps {
  private readonly windows = process.platform === "win32" ? new DesktopWindows() : undefined;
  private readonly icons = new DesktopIcons(
    (path) => nativeImage.createFromPath(path),
    (path) => app.getFileIcon(path, { size: "large" }),
    (agentType, evidence) => {
      if (process.env.AGENTDECK_DEBUG === "1")
        process.stdout.write(JSON.stringify({ type: "desktop-icon", agentType, ...evidence }) + "\n");
    },
    (path) => {
      const pixels = readExecutableIcon(path);
      return pixels ? nativeImage.createFromBitmap(pixels, { width: 64, height: 64 }) : undefined;
    },
  );
  private catalog?: { expires: number; entries: ReturnType<typeof discoverDesktops> };

  private discover(refresh = false) {
    if (refresh || !this.catalog || this.catalog.expires <= Date.now())
      this.catalog = { expires: Date.now() + 30000, entries: discoverDesktops() };
    return this.catalog.entries;
  }

  async installations(refresh = false): Promise<DesktopInstallation[]> {
    if (process.env.AGENTDECK_MOCK === "1") return [{ agentType: "mock", name: "Mock", installed: true }];
    const visible = this.windows?.list() ?? [];
    return Promise.all(
      (await this.discover(refresh)).map(
        async ({ agentType, name, installed, executablePath, packageDirectory }) => {
          const running = visible.find((window) => matchesDesktop(agentType, window.executable));
          const icon = await this.icons.load(agentType, {
            executablePath: executablePath ?? running?.executable,
            packageDirectory,
          });
          return { agentType, name, installed: installed || Boolean(running), icon };
        },
      ),
    );
  }

  async open(agentType: string) {
    const existing = this.windows?.list().find((window) => matchesDesktop(agentType, window.executable));
    if (existing) {
      if (this.windows?.focus(existing)) return;
      throw new Error("Windows 未切换到该应用。可以从任务栏打开它。");
    }
    const desktop = (await this.discover()).find((entry) => entry.agentType === agentType);
    if (!desktop?.launcher) throw new Error("未找到该 Desktop 的启动入口。");
    await launchDesktop(desktop.launcher);
  }
}
