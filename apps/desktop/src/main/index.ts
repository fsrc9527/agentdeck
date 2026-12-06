import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  screen,
  utilityProcess,
  type Rectangle,
  type UtilityProcess,
} from "electron";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  normalizeSettings,
  panelBounds,
  panelMinimum,
  readPanelBounds,
  roundedPanelShape,
} from "./settings.js";
import { DesktopApps } from "./desktop-apps.js";
import { createProcessJob } from "@agentdeck/windows/job";
import { nativeSetupTargets } from "@agentdeck/protocol";
import { z } from "zod";
import type { DesktopState, PanelMode } from "../preload/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const applicationRoot = resolve(here, "..");
if (process.platform === "win32") app.setAppUserModelId("io.agentdeck.desktop");
const executableDirectory = dirname(process.execPath);
const portable = app.isPackaged && existsSync(join(executableDirectory, "portable.flag"));
const dataDirectory =
  process.env.AGENTDECK_DATA_DIR ??
  (portable
    ? join(executableDirectory, "data")
    : join(process.env.LOCALAPPDATA ?? app.getPath("userData"), "AgentDeck"));
mkdirSync(dataDirectory, { recursive: true });
const browserProfile = join(dataDirectory, "profile");
mkdirSync(browserProfile, { recursive: true });
app.setPath("userData", browserProfile);
const settingsPath = join(dataDirectory, "desktop.json");
let stored: unknown;
try {
  stored = JSON.parse(readFileSync(settingsPath, "utf8"));
} catch {}
const settings = normalizeSettings(stored);
const storedPositions = stored as { bounds?: unknown; collapsedBounds?: unknown } | undefined;
const positions: Partial<Record<PanelMode, Rectangle>> = {
  expanded: readPanelBounds(storedPositions?.bounds),
  collapsed: readPanelBounds(storedPositions?.collapsedBounds),
};
let shapeKey: string | undefined;
nativeTheme.themeSource = settings.theme;
let window: BrowserWindow | null = null;
let child: UtilityProcess | null = null;
let socket: WebSocket | null = null;
let runtime: { url: string; adminToken: string; pid: number } | null = null;
let quitting = false;
let desktops: DesktopApps;

const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.exit(0);
app.on("second-instance", () => showWindow());
Menu.setApplicationMenu(null);

function saveSettings() {
  writeFileSync(
    settingsPath,
    JSON.stringify(
      { ...settings, bounds: positions.expanded, collapsedBounds: positions.collapsed },
      null,
      2,
    ),
  );
}
function rememberBounds() {
  if (window && !window.isMinimized()) positions[settings.panelMode] = window.getContentBounds();
}
function shapePanel() {
  if (!window || process.platform !== "win32" || window.isMinimized()) return;
  const { width, height } = window.getContentBounds();
  const display = screen.getDisplayMatching(window.getBounds());
  const key = `${settings.panelMode}:${width}x${height}@${display.scaleFactor}`;
  if (shapeKey === key) return;
  shapeKey = key;
  window.setShape(roundedPanelShape(width, height, settings.panelMode));
}
function setPanelMode(mode: PanelMode) {
  if (!window || settings.panelMode === mode) return;
  const previous = window.getContentBounds();
  positions[settings.panelMode] = previous;
  const { workArea } = screen.getDisplayMatching(previous);
  const bounds = panelBounds(workArea, positions[mode], mode, previous);
  const minimum = panelMinimum(mode, workArea);
  settings.panelMode = mode;
  window.setResizable(true);
  window.setMinimumSize(minimum.width, minimum.height);
  window.setContentBounds(bounds);
  window.setResizable(mode === "expanded");
  rememberBounds();
  shapePanel();
}
function showWindow() {
  if (window?.isMinimized()) window.restore();
  window?.show();
  window?.focus();
}
function windowOptions() {
  return {
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#181e25" : "#f8f9f8",
    webPreferences: {
      preload: join(applicationRoot, "preload", "index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
}
async function api(path: string, input?: unknown) {
  if (!runtime) throw new Error("The local Hub is still starting.");
  const response = await fetch(runtime.url + path, {
    method: input === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${runtime.adminToken}`, "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
  const value = await response.json();
  if (!response.ok || value.ok === false)
    throw new Error(value.message ?? `Hub request failed (${response.status})`);
  return value;
}
function secureContents(target: BrowserWindow) {
  target.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  target.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });
}

async function createWindow() {
  const mode = settings.panelMode;
  const saved = positions[mode];
  const anchor = saved ? undefined : positions.expanded;
  const last = saved ?? anchor;
  const { workArea } = last ? screen.getDisplayMatching(last) : screen.getPrimaryDisplay();
  const bounds = panelBounds(workArea, saved, mode, anchor);
  const minimum = panelMinimum(mode, workArea);
  window = new BrowserWindow({
    ...bounds,
    minWidth: minimum.width,
    minHeight: minimum.height,
    resizable: mode === "expanded",
    useContentSize: true,
    alwaysOnTop: settings.alwaysOnTop,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    show: false,
    icon: join(applicationRoot, "assets", process.platform === "win32" ? "icon.ico" : "icon.png"),
    ...windowOptions(),
  });
  secureContents(window);
  const updatePanel = () => {
    rememberBounds();
    shapePanel();
  };
  window.on("move", updatePanel);
  window.on("resize", updatePanel);
  window.on("restore", updatePanel);
  window.once("ready-to-show", () => {
    window?.setContentBounds(bounds);
    updatePanel();
    window?.show();
  });
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      app.quit();
    }
  });
  window.on("closed", () => {
    window = null;
  });
  await window.loadFile(join(applicationRoot, "renderer", "index.html"), {
    query: { panel: mode, theme: settings.theme },
  });
}

function connectEvents() {
  if (!runtime || quitting) return;
  socket = new WebSocket(runtime.url.replace("http:", "ws:") + "/events", {
    headers: { Authorization: `Bearer ${runtime.adminToken}` },
  });
  socket.on("message", (data) => {
    if (quitting) return;
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return;
    }
    window?.webContents.send("hub:event", event);
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    if (!quitting) setTimeout(connectEvents, 1000);
  });
}

async function launchHub() {
  const args = ["--data-dir", dataDirectory, "--shim", join(applicationRoot, "runtime", "agent-hub-mcp.mjs")];
  if (process.env.AGENTDECK_MOCK === "1") args.push("--mock");
  // The desktop owns this handle: terminating Electron closes it in the kernel,
  // even when the utility process or its SDK children cannot process IPC shutdown.
  const job = createProcessJob();
  try {
    child = utilityProcess.fork(join(applicationRoot, "runtime", "hub.mjs"), args, {
      stdio: "pipe",
      serviceName: "AgentDeck Hub",
      cwd: dataDirectory,
    });
  } catch (error) {
    job.close();
    throw error;
  }
  const ready = new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error("The local Hub did not become ready in time.")), 20000);
    let assignedPid: number | undefined;
    const attach = () => {
      try {
        if (!child?.pid) throw new Error("The Hub has no process identity.");
        if (assignedPid !== child.pid) {
          job.assign(child.pid);
          assignedPid = child.pid;
        }
      } catch (error) {
        clearTimeout(timer);
        child?.kill();
        reject(error);
      }
    };
    child!.once("spawn", attach);
    if (child!.pid) attach();
    let buffer = "";
    child!.stdout?.on("data", (data) => {
      buffer += data.toString();
      for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          if (JSON.parse(line).type === "ready") {
            attach();
            const next = JSON.parse(readFileSync(join(dataDirectory, "runtime.json"), "utf8"));
            if (next.pid !== assignedPid) {
              clearTimeout(timer);
              child?.kill();
              reject(new Error("The Hub process identity did not match its lifetime job."));
              continue;
            }
            runtime = next;
            clearTimeout(timer);
            resolveReady();
          }
        } catch {}
      }
    });
    child!.once("exit", (code) => {
      clearTimeout(timer);
      if (!runtime) reject(new Error(`The Hub exited during startup (${code}).`));
    });
    child!.stderr?.on("data", (data) => {
      if (process.env.AGENTDECK_DEBUG === "1") process.stderr.write(data);
    });
  });
  child.on("exit", () => {
    job.close();
    child = null;
    if (!quitting && window) window.webContents.send("hub:event", { type: "disconnected", sequence: 0 });
  });
  await ready;
  connectEvents();
}

function validateSender(event: Electron.IpcMainInvokeEvent) {
  if (event.sender.id !== window?.webContents.id) throw new Error("Unknown desktop sender.");
  if (event.senderFrame !== event.sender.mainFrame) throw new Error("Frame access denied.");
}
ipcMain.handle("hub:state", (event) => {
  validateSender(event);
  return api("/admin/state");
});
ipcMain.handle("desktop:installations", (event, refresh: unknown) => {
  validateSender(event);
  return desktops.installations(refresh === true);
});
ipcMain.handle("desktop:open", async (event, value: unknown) => {
  validateSender(event);
  const instanceId = z.string().min(1).max(240).parse(value);
  const state: DesktopState = await api("/admin/state");
  const agent = state.agents.find((entry) => entry.instanceId === instanceId);
  if (!agent) throw new Error("该 Desktop 已移出协作池。");
  await desktops.open(agent.agentType);
});
ipcMain.handle("hub:bus", async (event) => {
  validateSender(event);
  if (process.env.AGENTDECK_MOCK === "1") return {};
  const targets = await Promise.all(
    nativeSetupTargets.map(async (target) => {
      try {
        return [target, await api("/admin/setup_preview", { target })];
      } catch (error) {
        return [
          target,
          { target, conflict: (error as Error).message, connectionStatus: "conflict", configPaths: [] },
        ];
      }
    }),
  );
  return Object.fromEntries(targets);
});
ipcMain.handle("hub:action", async (event, action: string, input: unknown) => {
  validateSender(event);
  if (
    ![
      "open",
      "close",
      "role",
      "workspace",
      "send",
      "approve",
      "cancel",
      "snapshot",
      "search",
      "board",
      "setup_install",
      "setup_uninstall",
      "setup_reload",
      "worktree_preview",
      "worktree_changes",
      "worktree_view",
      "worktree_content",
      "worktree_resolve",
      "worktree_merge",
      "worktree_remove",
    ].includes(action)
  )
    throw new Error("Unsupported desktop action.");
  return api("/admin/" + action, input);
});
ipcMain.handle("window:choose-directory", async (event) => {
  validateSender(event);
  const result = await dialog.showOpenDialog(window!, { properties: ["openDirectory"] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle("settings", (event, values) => {
  validateSender(event);
  if (values?.theme && ["system", "light", "dark"].includes(values.theme)) {
    settings.theme = values.theme;
    nativeTheme.themeSource = settings.theme;
  }
  if (typeof values?.alwaysOnTop === "boolean") {
    settings.alwaysOnTop = values.alwaysOnTop;
    window?.setAlwaysOnTop(settings.alwaysOnTop);
  }
  if (values?.panelMode === "collapsed" || values?.panelMode === "expanded") setPanelMode(values.panelMode);
  if (values) {
    saveSettings();
    window?.webContents.send("hub:event", { type: "settings", data: settings, sequence: 0 });
  }
  return settings;
});
ipcMain.handle("window:action", async (event, action) => {
  validateSender(event);
  switch (action) {
    case "minimize":
      window?.minimize();
      break;
    case "close":
      app.quit();
      break;
  }
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  try {
    saveSettings();
  } catch (error) {
    console.error((error as Error).message);
  }
  socket?.close();
  const timer = setTimeout(() => {
    child?.kill();
    app.quit();
  }, 3000);
  child?.once("exit", () => {
    clearTimeout(timer);
    app.quit();
  });
  try {
    child?.postMessage("shutdown");
  } catch {
    child?.kill();
  }
  if (!child) {
    clearTimeout(timer);
    app.quit();
  }
});

if (primaryInstance)
  void app
    .whenReady()
    .then(async () => {
      desktops = new DesktopApps();
      await launchHub();
      await createWindow();
    })
    .catch((error) => {
      if (quitting) return;
      dialog.showErrorBox("AgentDeck 启动失败", error.message);
      app.quit();
    });
