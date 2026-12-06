import { execFile, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { win32 } from "node:path";
import { promisify } from "node:util";

const desktops = [
  {
    agentType: "antigravity",
    name: "Antigravity",
    names: ["antigravity.exe"],
    start: /^electron\.app\.antigravity$/i,
    paths: ["Programs/antigravity/Antigravity.exe"],
  },
  {
    agentType: "codex",
    name: "Codex",
    names: ["chatgpt.exe", "codex.exe"],
    start: /^OpenAI\.Codex_[\w]+!App$/i,
    msix: "App",
    paths: [],
  },
  {
    agentType: "claude-code",
    name: "Claude",
    names: ["claude.exe"],
    start: /^Claude_[\w]+!Claude$/i,
    msix: "Claude",
    paths: ["Programs/Claude/Claude.exe"],
  },
  {
    agentType: "opencode",
    name: "OpenCode",
    names: ["opencode.exe"],
    start: /^ai\.opencode\.desktop$/i,
    paths: ["Programs/@opencode-aidesktop/OpenCode.exe"],
  },
  {
    agentType: "qoder-cn",
    name: "Qoder CN",
    names: ["qoder cn.exe"],
    start: /^com\.qodercn\.app$/i,
    paths: ["Programs/Qoder CN/Qoder CN.exe"],
  },
  {
    agentType: "dsh",
    name: "DeepSeek Harness",
    names: ["deepseek harness.exe", "dsh.exe"],
    start: /^com\.deepseek\.dsh$/i,
    paths: ["Programs/DeepSeek Harness/DeepSeek Harness.exe"],
  },
  {
    agentType: "workbuddy",
    name: "WorkBuddy",
    names: ["workbuddy.exe", "workbuddy-app.exe"],
    start: /^WorkBuddy\.WorkBuddy$/i,
    paths: ["Programs/WorkBuddy/WorkBuddy.exe"],
  },
  {
    agentType: "zcode",
    name: "ZCode",
    names: ["zcode.exe"],
    start: /^dev\.zcode\.app$/i,
    paths: ["Programs/ZCode/ZCode.exe"],
  },
] as const;

export type DesktopLauncher = { kind: "app"; id: string } | { kind: "exe"; path: string };
export interface DesktopRegistration {
  starts?: { AppID: string }[];
  installs?: {
    DisplayName?: string;
    DisplayIcon?: string;
    InstallLocation?: string;
    UninstallString?: string;
  }[];
  packages?: { PackageFamilyName: string; InstallLocation: string }[];
}
export interface DesktopEntry {
  agentType: (typeof desktops)[number]["agentType"];
  name: string;
  installed: boolean;
  launcher?: DesktopLauncher;
  executablePath?: string;
  packageDirectory?: string;
}
export const matchesDesktop = (agentType: string, path: string) =>
  desktops.some(
    (desktop) =>
      desktop.agentType === agentType &&
      desktop.names.some((name) => name === win32.basename(path).toLowerCase()),
  );

function executable(path: string) {
  if (!win32.isAbsolute(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
const unquote = (value: string) => value.trim().replace(/^"|"$/g, "");
function uninstallDirectory(command: string | undefined) {
  // Only use the program path as a discovery hint. Its arguments are never used.
  const match = command?.trim().match(/^(?:"([^"]+\.exe)"|([^"]+?\.exe))(?=\s|$)/i);
  const path = match?.[1] ?? match?.[2];
  return path && win32.isAbsolute(path) ? win32.dirname(path) : undefined;
}

export function detectDesktops(
  registration: DesktopRegistration,
  local: string,
  exists = executable,
): DesktopEntry[] {
  return desktops.map((desktop) => {
    const appId = registration.starts?.find(
      (item) => typeof item.AppID === "string" && desktop.start.test(item.AppID),
    )?.AppID;
    const msix = "msix" in desktop ? desktop.msix : undefined;
    const pkg = msix
      ? registration.packages?.find(
          (item) =>
            typeof item.PackageFamilyName === "string" &&
            typeof item.InstallLocation === "string" &&
            win32.isAbsolute(item.InstallLocation) &&
            (appId
              ? item.PackageFamilyName.toLowerCase() === appId.split("!")[0]?.toLowerCase()
              : desktop.start.test(item.PackageFamilyName + "!" + msix)),
        )
      : undefined;
    const packageDirectory = pkg?.InstallLocation;
    const shellId = appId ?? (pkg && pkg.PackageFamilyName + "!" + msix);
    const registered = (registration.installs ?? []).filter((item) => {
      const name = item.DisplayName?.trim().toLowerCase(),
        target = desktop.name.toLowerCase();
      return name === target || name?.startsWith(target + " ");
    });
    const paths = [
      ...(packageDirectory ? desktop.names.map((name) => win32.join(packageDirectory, "app", name)) : []),
      ...registered.flatMap((item) => {
        const directories = [
          item.InstallLocation && unquote(item.InstallLocation),
          uninstallDirectory(item.UninstallString),
        ];
        return [
          ...(item.DisplayIcon ? [unquote(item.DisplayIcon.replace(/,\s*-?\d+\s*$/, ""))] : []),
          ...directories.flatMap((directory) =>
            directory && win32.isAbsolute(directory)
              ? desktop.names.map((name) => win32.join(directory, name))
              : [],
          ),
        ];
      }),
      ...desktop.paths.map((path) => win32.join(local, path)),
    ];
    const executablePath = paths.find(
      (path) => win32.isAbsolute(path) && matchesDesktop(desktop.agentType, path) && exists(path),
    );
    const launcher: DesktopLauncher | undefined =
      msix && shellId
        ? { kind: "app", id: shellId }
        : executablePath
          ? { kind: "exe", path: executablePath }
          : shellId
            ? { kind: "app", id: shellId }
            : undefined;
    return {
      agentType: desktop.agentType,
      name: desktop.name,
      installed: Boolean(launcher),
      launcher,
      executablePath,
      packageDirectory,
    };
  });
}
const powershellPrelude = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$ProgressPreference = 'SilentlyContinue'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
];
async function registrationQuery<T>(lines: string[], timeout = 18000): Promise<T[]> {
  const command = [...powershellPrelude, ...lines].join("\n");
  const powershell = win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  try {
    const { stdout } = await promisify(execFile)(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(command, "utf16le").toString("base64"),
      ],
      {
        windowsHide: true,
        timeout,
        maxBuffer: 2 * 1024 * 1024,
        encoding: "utf8",
      },
    );
    const result: unknown = JSON.parse(stdout.replace(/^\uFEFF/, ""));
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}
export async function discoverDesktops() {
  if (process.platform !== "win32") return detectDesktops({}, "");
  const local = process.env.LOCALAPPDATA ?? "";
  const [installs, packages] = await Promise.all([
    registrationQuery<NonNullable<DesktopRegistration["installs"]>[number]>([
      "$uninstall = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
      "ConvertTo-Json -InputObject @(Get-ItemProperty -Path $uninstall | Select-Object DisplayName,DisplayIcon,InstallLocation,UninstallString) -Compress",
    ]),
    registrationQuery<NonNullable<DesktopRegistration["packages"]>[number]>([
      "ConvertTo-Json -InputObject @(foreach ($name in 'OpenAI.Codex','Claude') { Get-AppxPackage -Name $name | Select-Object PackageFamilyName,InstallLocation }) -Compress",
    ]),
  ]);
  const catalog = detectDesktops({ installs, packages }, local);
  const linkNames = catalog
    .filter((app) => !app.installed || (!app.executablePath && !app.packageDirectory))
    .flatMap((app) => (app.agentType === "zcode" ? [app.name, "智谱 ZCode"] : [app.name]));
  if (!linkNames.length) return catalog;
  const [starts, shortcuts] = await Promise.all([
    registrationQuery<NonNullable<DesktopRegistration["starts"]>[number]>(
      ["ConvertTo-Json -InputObject @(Get-StartApps | Select-Object AppID) -Compress"],
      8500,
    ),
    registrationQuery<NonNullable<DesktopRegistration["installs"]>[number]>(
      [
        "$names = @(" + linkNames.map((name) => "'" + name.replaceAll("'", "''") + "'").join(",") + ")",
        "$folders = @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('CommonPrograms')) | Where-Object { $_ }",
        "$shell = New-Object -ComObject WScript.Shell",
        "$links = @(Get-ChildItem -LiteralPath $folders -Filter '*.lnk' -File -Recurse | Where-Object { $names -contains $_.BaseName })",
        "ConvertTo-Json -InputObject @(foreach ($link in $links) { @{ DisplayName = ($link.BaseName -replace '^智谱 ', ''); DisplayIcon = $shell.CreateShortcut($link.FullName).TargetPath } }) -Compress",
      ],
      8500,
    ),
  ]);
  return detectDesktops({ starts, installs: [...installs, ...shortcuts], packages }, local);
}
export async function launchDesktop(launcher: DesktopLauncher) {
  const file =
    launcher.kind === "exe"
      ? launcher.path
      : win32.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe");
  const args = launcher.kind === "app" ? ["shell:AppsFolder\\" + launcher.id] : [];
  // Use WorkBuddy's desktop sidecar transport and start it on the first local task.
  const env = matchesDesktop("workbuddy", file)
    ? {
        ...process.env,
        WORKBUDDY_ENABLE_LOCAL_HARNESS_SESSION_TRANSPORT: "0",
        WORKBUDDY_CLI_PREWARM_POOL_SIZE: "0",
      }
    : undefined;
  await new Promise<void>((ready, reject) => {
    const child = spawn(file, args, { detached: true, stdio: "ignore", cwd: win32.dirname(file), env });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      ready();
    });
  });
}
