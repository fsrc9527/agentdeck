import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { launchDesktop } from "./support.js";

test("installs, connects and uninstalls native MCP through the desktop using an isolated config home", async ({}, testInfo) => {
  const desktop = await launchDesktop(200, { native: true, isolateNativeConfig: true });
  const { page, admin, directory } = desktop;
  let client: any;
  try {
    const actor = await admin("/admin/open", {
      agentType: "codex",
      cwd: directory,
      displayName: "Codex setup acceptance",
    });
    await page.getByLabel("Codex setup acceptance 角色").selectOption("master");
    const master = page.locator('.member-row[data-role="master"]');
    await master.getByRole("button", { name: "连接总线", exact: true }).click();
    await expect(master.getByRole("button", { name: "重连总线", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    const row = dialog.locator(".bus-row").filter({ has: page.getByText("Codex", { exact: true }) });
    await expect(row.getByRole("button", { name: "重连", exact: true })).toBeEnabled();
    const config = join(directory, "native-home", ".codex", "config.toml"),
      binding = join(directory, "native-setup", "codex", "binding.json");
    const require = createRequire(resolve("packages/hub-daemon/package.json"));
    const parsed = require("smol-toml").parse(readFileSync(config, "utf8")),
      entry = parsed.mcp_servers.agent_hub;
    expect(entry.env.AGENTDECK_BINDING_FILE).toBe(binding);
    expect(readFileSync(config, "utf8")).not.toContain(JSON.parse(readFileSync(binding, "utf8")).token);
    const { Client } = await import(
      pathToFileURL(require.resolve("@modelcontextprotocol/sdk/client/index.js")).href
    );
    const { StdioClientTransport } = await import(
      pathToFileURL(require.resolve("@modelcontextprotocol/sdk/client/stdio.js")).href
    );
    client = new Client({ name: "native-setup-desktop-acceptance", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({ command: entry.command, args: entry.args, env: entry.env, stderr: "pipe" }),
    );
    expect((await client.listTools()).tools).toHaveLength(9);
    await expect(row).toContainText("协作总线已连通");
    const result = await client.callTool({ name: "hub_list_agents", arguments: {} });
    expect(result.structuredContent.caller.instanceId).toBe(actor.instanceId);
    await page.screenshot({ path: testInfo.outputPath("native-setup-connected.png") });
    await dialog.getByRole("button", { name: "关闭弹窗" }).click();
    await expect(master.getByText("总线已连接")).toBeVisible();
    await admin("/admin/role", { instanceId: actor.instanceId, role: "off" });
    await expect.poll(async () => JSON.parse(readFileSync(binding, "utf8")).state).toBe("off");
    await expect(client.listTools()).rejects.toThrow(/Enable Read-Only or Master/);
    await page.getByRole("button", { name: "Codex setup acceptance 详情" }).click();
    await page.getByRole("button", { name: "移出协作池" }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect(row).toContainText("实例已关闭");
    await row.getByRole("button", { name: "卸载并恢复", exact: true }).click();
    await expect(row).toContainText("尚未登记");
    expect(existsSync(config)).toBe(false);
    expect(existsSync(binding)).toBe(false);
    await page.screenshot({ path: testInfo.outputPath("native-setup-uninstalled.png") });
  } finally {
    await client?.close();
    await desktop.close();
  }
});

test("the selected Master can open the exact settings row for a conflicting registration", async () => {
  const desktop = await launchDesktop(100, { native: true, isolateNativeConfig: true });
  const { page, admin, directory } = desktop;
  try {
    const home = join(directory, "native-home", ".zcode", "cli");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "config.json"),
      '{"mcp":{"servers":{"agent_hub":{"type":"stdio","command":"user-owned"}}}}',
    );
    const agents = [
      "antigravity",
      "codex",
      "claude-code",
      "opencode",
      "qoder-cn",
      "dsh",
      "workbuddy",
      "zcode",
    ];
    for (const agentType of agents) await admin("/admin/open", { agentType, cwd: directory, role: "worker" });
    const members = page.getByRole("region", { name: "协作成员" });
    await expect(members.locator(".member-row")).toHaveCount(8);
    await page.getByLabel("workbuddy 角色").selectOption("master");
    await page.getByLabel("zcode 角色").selectOption("master");
    await expect(page.getByLabel("workbuddy 角色")).toHaveValue("worker");
    await members.getByRole("button", { name: "处理连接", exact: true }).click();
    await expect(page.getByRole("region", { name: "ZCode 总线", exact: true })).toBeFocused();
  } finally {
    await desktop.close();
  }
});
