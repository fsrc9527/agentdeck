import { win32 } from "node:path";
import { expect, it } from "vitest";
import { detectDesktops, matchesDesktop } from "../src/catalog.js";

it("discovers eight installed Desktops, including versioned entries and both MSIX packages", () => {
  const paths = [
    "D:/Apps/Qoder CN/Qoder CN.exe",
    "D:/Profiles/local/Programs/antigravity/Antigravity.exe",
    "D:/WindowsApps/Codex/app/chatgpt.exe",
    "D:/Apps/DeepSeek Harness/DeepSeek Harness.exe",
    "D:/Apps/WorkBuddy/WorkBuddy.exe",
    "D:/Apps/ZCode/ZCode.exe",
  ].map(win32.normalize);
  const result = detectDesktops(
    {
      starts: [
        { AppID: "OpenAI.Codex_example!App" },
        { AppID: "Claude_example!Claude" },
        { AppID: "ai.opencode.desktop" },
      ],
      packages: [
        { PackageFamilyName: "OpenAI.Codex_other", InstallLocation: "D:\\Wrong" },
        { PackageFamilyName: "openai.codex_example", InstallLocation: "D:\\WindowsApps\\Codex" },
        { PackageFamilyName: "Claude_example", InstallLocation: "D:\\WindowsApps\\Claude" },
      ],
      installs: [
        {
          DisplayName: "Qoder CN 0.5.7",
          UninstallString: '"D:/Apps/Qoder CN/Uninstall Qoder CN.exe" /currentuser',
        },
        { DisplayName: "DeepSeek Harness 0.2.0-rc.2", InstallLocation: "D:/Apps/DeepSeek Harness" },
        { DisplayName: "WorkBuddy 5.12.2", DisplayIcon: '"D:\\Apps\\WorkBuddy\\WorkBuddy.exe",-3' },
        {
          DisplayName: "ZCode (3.14.5)",
          DisplayIcon: "D:/Apps/ZCode/uninstaller.ico",
          UninstallString: "D:/Apps/ZCode/Uninstall ZCode.exe /currentuser",
        },
      ],
    },
    "D:/Profiles/local",
    (candidate) => paths.some((path) => path.toLowerCase() === candidate.toLowerCase()),
  );
  expect(result).toHaveLength(8);
  expect(result.every((item) => item.installed)).toBe(true);
  expect(result.find((item) => item.agentType === "codex")).toMatchObject({
    launcher: { kind: "app", id: "OpenAI.Codex_example!App" },
    packageDirectory: "D:\\WindowsApps\\Codex",
    executablePath: paths[2],
  });
  expect(result.find((item) => item.agentType === "claude-code")?.packageDirectory).toBe(
    "D:\\WindowsApps\\Claude",
  );
  expect(result.find((item) => item.agentType === "qoder-cn")?.launcher).toEqual({
    kind: "exe",
    path: win32.join("D:/Apps/Qoder CN", "qoder cn.exe"),
  });
  expect(result.find((item) => item.agentType === "antigravity")?.launcher).toEqual({
    kind: "exe",
    path: paths[1],
  });
  expect(result.find((item) => item.agentType === "workbuddy")?.executablePath).toBe(paths[4]);
  expect(result.find((item) => item.agentType === "zcode")?.executablePath?.toLowerCase()).toBe(
    paths[5]!.toLowerCase(),
  );
});
it("ignores incorrectly named executables and Qoder IDE windows", () => {
  expect(matchesDesktop("qoder-cn", "D:/Apps/Qoder CN IDE.exe")).toBe(false);
  expect(matchesDesktop("qoder-cn", "D:/Apps/QODER CN.EXE")).toBe(true);
  expect(matchesDesktop("codex", "C:/WindowsApps/ChatGPT.exe")).toBe(true);
  expect(
    detectDesktops(
      {
        starts: [{ AppID: "OpenAI.Other_example!App" }],
        installs: [{ DisplayName: "Qoder CN", DisplayIcon: '"D:/Apps/Qoder CN IDE.exe",0' }],
      },
      "",
      (path) => /qoder cn ide\.exe$/i.test(path),
    ).every((entry) => !entry.installed),
  ).toBe(true);
  expect(matchesDesktop("workbuddy", "D:/WorkBuddy/versions/current/WorkBuddy-app.exe")).toBe(true);
});
