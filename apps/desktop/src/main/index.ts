import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  screen,
  utilityProcess,
  type UtilityProcess,
} from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { normalizeSettings } from "./settings.js";
import { NativeWindowService } from "./native-windows.js";
import { nativeDockModes } from "@agentdeck/win-dock/types";
import { createProcessJob } from "@agentdeck/win-dock/job";
import { nativeSetupTargets } from "@agentdeck/protocol";
import { z } from "zod";

const here = dirname(fileURLToPath(import.meta.url));
const applicationRoot = resolve(here, "..");
if (process.platform === "win32") app.setAppUserModelId("io.agentdeck.desktop");
const dataDirectory =
  process.env.AGENTDECK_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? app.getPath("userData"), "AgentDeck");
mkdirSync(dataDirectory, { recursive: true });
const browserProfile = join(dataDirectory, "profile");
mkdirSync(browserProfile, { recursive: true });
app.setPath("userData", browserProfile);
const settingsPath = join(dataDirectory, "desktop.json");
let settings = normalizeSettings(null);
try {
  settings = normalizeSettings(JSON.parse(readFileSync(settingsPath, "utf8")));
} catch {}
nativeTheme.themeSource = settings.theme;
let window: BrowserWindow | null = null;
let child: UtilityProcess | null = null;
let socket: WebSocket | null = null;
let runtime: { url: string; adminToken: string; pid: number } | null = null;
let quitting = false;
let nativeWindows: NativeWindowService | null = null;

const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.exit(0);
app.on("second-instance", () => showWindow());
Menu.setApplicationMenu(null);

function saveSettings() {
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
}
function showWindow() {
  if (window?.isMinimized()) window.restore();
  window?.show();
  window?.focus();
}
function windowOptions() {
  return {
    backgroundColor: "#111318",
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
  const workArea = screen.getPrimaryDisplay().workArea;
  window = new BrowserWindow({
    width: Math.min(1400, workArea.width),
    height: Math.min(900, workArea.height),
    minWidth: 840,
    minHeight: 560,
    frame: false,
    show: false,
    icon: join(applicationRoot, "assets", process.platform === "win32" ? "icon.ico" : "icon.png"),
    ...windowOptions(),
  });
  secureContents(window);
  nativeWindows = new NativeWindowService(
    window,
    dataDirectory,
    api,
    () => window?.webContents.send("hub:event", { type: "native-windows", sequence: 0 }),
    () => settings.autoLaunchDesktop,
    (instanceId) => window?.webContents.send("hub:event", { type: "navigate", instanceId, sequence: 0 }),
  );
  window.once("ready-to-show", () => window?.show());
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      app.quit();
    }
  });
  window.on("closed", () => {
    try {
      nativeWindows?.dispose();
    } catch (error) {
      console.error((error as Error).message);
    }
    nativeWindows = null;
    window = null;
  });
  await window.loadFile(join(applicationRoot, "renderer", "index.html"));
}

function connectEvents() {
  if (!runtime) return;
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
    if (event.type === "registry") void nativeWindows?.synchronizeRegistry().catch(() => {});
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
ipcMain.handle("hub:installations", (event) => {
  validateSender(event);
  return nativeWindows?.installations() ?? [];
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
  if (action === "close" && typeof (input as any)?.instanceId === "string")
    nativeWindows?.detach((input as any).instanceId);
  const result = await api("/admin/" + action, input);
  if (action === "open") void nativeWindows?.synchronizeRegistry().catch(() => {});
  return result;
});
const windowIdentity = z
  .object({
    id: z.string().regex(/^[a-f\d]{1,16}$/i),
    processId: z.number().int().positive(),
    startedAt: z.string().regex(/^\d+$/),
    executable: z.string().min(1).max(32768),
  })
  .strict();
const windowMode = z.enum(nativeDockModes),
  instanceId = z.string().min(1).max(120);
const nativeWindowRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("state") }).strict(),
  z.object({ action: z.literal("list"), instanceId, all: z.boolean().optional() }).strict(),
  z
    .object({
      action: z.literal("attach"),
      instanceId,
      window: windowIdentity,
      mode: windowMode.optional(),
      allowOther: z.boolean().optional(),
    })
    .strict(),
  z.object({ action: z.literal("detach"), instanceId }).strict(),
  z.object({ action: z.literal("activate"), instanceId }).strict(),
  z.object({ action: z.literal("select"), instanceId }).strict(),
  z.object({ action: z.literal("capture"), instanceId, launch: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("cancel_capture"), instanceId }).strict(),
  z.object({ action: z.literal("mode"), instanceId, mode: windowMode.optional() }).strict(),
  z
    .object({
      action: z.literal("layout"),
      instanceId: instanceId.nullable(),
      rectangle: z
        .object({
          x: z.number().finite(),
          y: z.number().finite(),
          width: z.number().finite(),
          height: z.number().finite(),
          rightInset: z.number().finite().nonnegative(),
          bottomInset: z.number().finite().nonnegative(),
        })
        .strict()
        .optional(),
      visible: z.boolean(),
    })
    .strict(),
]);
ipcMain.handle("native-windows", (event, input) => {
  validateSender(event);
  if (event.sender.id !== window?.webContents.id) throw new Error("窗口操作只允许来自主工作区。");
  return (
    nativeWindows?.request(nativeWindowRequest.parse(input)) ?? {
      supported: false,
      bindings: [],
      captures: {},
      icons: {},
      error: "主窗口未就绪。",
    }
  );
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
  if (typeof values?.autoLaunchDesktop === "boolean") settings.autoLaunchDesktop = values.autoLaunchDesktop;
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
    case "maximize":
      if (window?.isMaximized()) window.unmaximize();
      else window?.maximize();
      break;
    case "close":
      app.quit();
      break;
    case "show":
      showWindow();
      break;
  }
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  try {
    nativeWindows?.dispose();
  } catch (error) {
    dialog.showErrorBox("AgentDeck 窗口尚未恢复", (error as Error).message);
    return;
  }
  quitting = true;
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
      screen.on("display-metrics-changed", () => nativeWindows?.displayChanged());
      screen.on("display-removed", () => nativeWindows?.displayChanged());
      await launchHub();
      await createWindow();
    })
    .catch((error) => {
      dialog.showErrorBox("AgentDeck 启动失败", error.message);
      app.quit();
    });
