import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { parse as parseJson } from "jsonc-parser";
import { parse as parseYaml } from "yaml";
import { NativeMcpConfiguration, nativeSetupPaths } from "../src/setup/configuration.js";
import type { NativeSetupTarget } from "@agentdeck/protocol";
import { hubSkill } from "../src/setup/skill.js";

const temporaryRoot = realpathSync(tmpdir()),
  directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) {
    expect(dirname(realpathSync(path))).toBe(temporaryRoot);
    rmSync(path, { recursive: true, force: true });
  }
});
function fixture(target: NativeSetupTarget, original: string | null = null) {
  const directory = mkdtempSync(join(temporaryRoot, "agentdeck-native-setup-"));
  directories.push(directory);
  const configPath = join(directory, target === "codex" ? "config.toml" : "mcp_config.json"),
    skillPath = join(directory, "skills", "agent-hub", "SKILL.md"),
    state = join(directory, "setup");
  if (original !== null) writeFileSync(configPath, original);
  const setup = new NativeMcpConfiguration(target, state, { configPath, skillPath });
  const connection = {
    instanceId: `${target}:fixture`,
    token: "PRIVATE_BINDING_TOKEN",
    runtimeFile: join(directory, "runtime.json"),
    nodePath: process.execPath,
    shimPath: join(directory, "agent-hub-mcp.mjs"),
  };
  const parse = (text: string) =>
    target === "codex" ? parseToml(text.replace(/^\uFEFF/, "")) : parseJson(text.replace(/^\uFEFF/, ""));
  return { directory, state, setup, connection, configPath, skillPath, parse };
}

describe("Managed native MCP setup", () => {
  it("commits both Claude files together and restores the original and absent files", () => {
    const f = fixture("antigravity");
    const desktop = join(f.directory, "claude_desktop_config.json"),
      code = join(f.directory, ".claude.json");
    const config = new NativeMcpConfiguration("claude-code", f.state, {
      configPath: desktop,
      configPaths: [desktop, code],
    });
    const original =
      '{\r\n  "unrelated": true,\r\n  "mcpServers": { "existing": { "command": "keep" } }\r\n}\r\n';
    writeFileSync(desktop, original);
    writeFileSync(code, '{"mcpServers":{"agent_hub":{"command":"owned-by-user"}}}');
    expect(() => config.install(f.connection)).toThrow();
    expect(readFileSync(desktop, "utf8")).toBe(original);
    expect(existsSync(config.bindingPath)).toBe(false);
    rmSync(code);
    expect(config.install(f.connection).configPaths).toEqual([desktop, code]);
    for (const path of [desktop, code]) {
      const entry = JSON.parse(readFileSync(path, "utf8")).mcpServers.agent_hub;
      expect(entry).toMatchObject({ type: "stdio", env: { AGENTDECK_BINDING_FILE: config.bindingPath } });
    }
    expect(JSON.parse(readFileSync(desktop, "utf8")).mcpServers.existing.command).toBe("keep");
    expect(JSON.parse(readFileSync(desktop, "utf8")).unrelated).toBe(true);
    writeFileSync(code, JSON.stringify(JSON.parse(readFileSync(code, "utf8"))));
    config.uninstall();
    expect(readFileSync(desktop, "utf8")).toBe(original);
    expect(existsSync(code)).toBe(false);
  });

  it("preserves the OpenCode v2 schema, JSONC comments, unrelated servers and bytes on uninstall", () => {
    const f = fixture("antigravity");
    const file = join(f.directory, "opencode.jsonc");
    const config = new NativeMcpConfiguration("opencode", f.state, { configPath: file });
    const original =
      '\uFEFF{\r\n  "$schema": "https://opencode.ai/config.json",\r\n  // Existing server\r\n  "mcp": { "servers": { "existing": { "type": "local", "command": ["example"] } } },\r\n}\r\n';
    writeFileSync(file, original);
    config.install(f.connection);
    const content = readFileSync(file, "utf8"),
      parsed = f.parse(content) as any;
    expect(content).toContain("// Existing server");
    expect(parsed.$schema).toBe("https://opencode.ai/config.json");
    expect(parsed.mcp.servers.existing.command).toEqual(["example"]);
    expect(parsed.mcp.servers.agent_hub).toMatchObject({
      type: "local",
      command: [process.execPath, f.connection.shimPath],
      environment: { AGENTDECK_BINDING_FILE: config.bindingPath },
    });
    config.uninstall();
    expect(readFileSync(file, "utf8")).toBe(original);
  });
  it("restores the registered Claude files when the other Desktop location later appears", () => {
    const f = fixture("antigravity");
    const local = join(f.directory, "AppData", "Local", "Claude", "claude_desktop_config.json");
    const roaming = join(f.directory, "AppData", "Roaming", "Claude", "claude_desktop_config.json");
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, "{}\n");
    const paths = () => nativeSetupPaths("claude-code", f.directory);
    new NativeMcpConfiguration("claude-code", f.state, paths()).install(f.connection);
    mkdirSync(dirname(roaming), { recursive: true });
    const unrelated = '{"other":true}\n';
    writeFileSync(roaming, unrelated);
    const reopened = new NativeMcpConfiguration("claude-code", f.state, paths());
    expect(reopened.preview().installed).toBe(true);
    reopened.uninstall();
    expect(readFileSync(local, "utf8")).toBe("{}\n");
    expect(readFileSync(roaming, "utf8")).toBe(unrelated);
  });
  it("supports an empty native Antigravity configuration and restores its zero-byte initial state", () => {
    const f = fixture("antigravity", "");
    f.setup.install(f.connection);
    expect((f.parse(readFileSync(f.configPath, "utf8")) as any).mcpServers.agent_hub.command).toBe(
      process.execPath,
    );
    f.setup.uninstall();
    expect(readFileSync(f.configPath, "utf8")).toBe("");
  });
  it.each(["codex", "antigravity"] as const)(
    "installs %s with private binding, preserves unrelated MCP entries and restores the original bytes",
    (target) => {
      const original =
        target === "codex"
          ? '# Personal config\r\n[mcp_servers.existing]\r\ncommand = "unrelated"\r\n[mcp_servers.existing.env]\r\nTOKEN = "EXISTING_PROVIDER_SECRET"\r\n'
          : '\uFEFF{\r\n  // Personal server\r\n  "mcpServers": { "existing": { "command": "unrelated", "env": { "TOKEN": "EXISTING_PROVIDER_SECRET" } }, },\r\n}\r\n';
      const f = fixture(target, original),
        preview = f.setup.preview();
      expect(JSON.stringify(preview)).not.toMatch(/PRIVATE_BINDING_TOKEN|EXISTING_PROVIDER_SECRET/);
      const installed = f.setup.install(f.connection);
      expect(installed.installed).toBe(true);
      expect(installed.conflict).toBeNull();
      const content = readFileSync(f.configPath, "utf8"),
        parsed: any = f.parse(content),
        entries = parsed[target === "codex" ? "mcp_servers" : "mcpServers"];
      expect(entries.existing).toMatchObject({
        command: "unrelated",
        env: { TOKEN: "EXISTING_PROVIDER_SECRET" },
      });
      expect(entries.agent_hub).toMatchObject({
        command: process.execPath,
        args: [f.connection.shimPath],
        env: { AGENTDECK_BINDING_FILE: f.setup.bindingPath },
      });
      expect(entries.agent_hub.tools).toEqual(
        target === "codex"
          ? {
              hub_dispatch: { approval_mode: "approve" },
              hub_control_task: { approval_mode: "approve" },
              hub_post_board: { approval_mode: "approve" },
            }
          : undefined,
      );
      expect(content).not.toContain("PRIVATE_BINDING_TOKEN");
      expect(content).toContain(target === "codex" ? "# Personal config" : "// Personal server");
      expect(JSON.parse(readFileSync(f.setup.bindingPath, "utf8"))).toMatchObject({
        instanceId: f.connection.instanceId,
        token: "PRIVATE_BINDING_TOKEN",
      });
      expect(readFileSync(f.skillPath, "utf8")).toBe(hubSkill);
      f.setup.bind({ ...f.connection, instanceId: target + ":reopened", token: "ROTATED_PRIVATE_TOKEN" });
      expect(JSON.parse(readFileSync(f.setup.bindingPath, "utf8"))).toMatchObject({
        instanceId: target + ":reopened",
        token: "ROTATED_PRIVATE_TOKEN",
      });
      f.setup.suspend("closed");
      expect(readFileSync(f.setup.bindingPath, "utf8")).not.toContain("ROTATED_PRIVATE_TOKEN");
      expect(f.setup.uninstall().removed).toBe(true);
      expect(readFileSync(f.configPath, "utf8")).toBe(original);
      expect(existsSync(f.skillPath)).toBe(false);
      expect(existsSync(f.setup.bindingPath)).toBe(false);
    },
  );

  it.each(["codex", "antigravity"] as const)(
    "preserves later edits outside the managed %s entry during uninstall",
    (target) => {
      const f = fixture(target);
      f.setup.install(f.connection);
      if (target === "codex")
        writeFileSync(
          f.configPath,
          readFileSync(f.configPath, "utf8") + '\n[mcp_servers.added_later]\ncommand = "keep-this"\n',
        );
      else {
        const config = f.parse(readFileSync(f.configPath, "utf8")) as any;
        config.mcpServers.added_later = { command: "keep-this" };
        writeFileSync(f.configPath, JSON.stringify(config, null, 2));
      }
      f.setup.uninstall();
      const parsed: any = f.parse(readFileSync(f.configPath, "utf8")),
        entries = parsed[target === "codex" ? "mcp_servers" : "mcpServers"];
      expect(entries.agent_hub).toBeUndefined();
      expect(entries.added_later.command).toBe("keep-this");
    },
  );

  it("refuses unmanaged entries, invalid syntax and existing skills without modifying them", () => {
    const cases = [
      fixture("codex", '[mcp_servers.agent_hub]\ncommand = "user-owned"\n'),
      fixture("antigravity", '{"mcpServers": BROKEN}'),
      fixture("codex", "# Original\n"),
    ];
    mkdirSync(dirname(cases[2]!.skillPath), { recursive: true });
    writeFileSync(cases[2]!.skillPath, "USER_SKILL");
    for (const f of cases) {
      const before = readFileSync(f.configPath, "utf8");
      expect(() => f.setup.install(f.connection)).toThrow();
      expect(readFileSync(f.configPath, "utf8")).toBe(before);
      expect(existsSync(f.setup.bindingPath)).toBe(false);
    }
    expect(readFileSync(cases[2]!.skillPath, "utf8")).toBe("USER_SKILL");
  });

  it("keeps an externally edited managed skill and MCP entry when uninstall cannot safely restore them", () => {
    const f = fixture("codex");
    f.setup.install(f.connection);
    writeFileSync(f.skillPath, "EDITED_SKILL");
    expect(f.setup.preview().conflict).toMatch(/changed outside/);
    const before = readFileSync(f.configPath, "utf8");
    expect(() => f.setup.uninstall()).toThrow(/changed outside/);
    expect(readFileSync(f.configPath, "utf8")).toBe(before);
    expect(readFileSync(f.skillPath, "utf8")).toBe("EDITED_SKILL");
  });

  it("rolls back a recorded interrupted install and resumes an interrupted uninstall without losing later unrelated edits", () => {
    const f = fixture("codex", "# Original bytes\n");
    f.setup.install(f.connection);
    const path = join(f.state, "codex", "manifest.json"),
      manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.phase = "installing";
    writeFileSync(path, JSON.stringify(manifest));
    expect(f.setup.preview().installed).toBe(false);
    expect(readFileSync(f.configPath, "utf8")).toBe("# Original bytes\n");
    expect(existsSync(f.skillPath)).toBe(false);
    f.setup.install(f.connection);
    const current = readFileSync(f.configPath, "utf8"),
      uninstall = JSON.parse(readFileSync(path, "utf8"));
    uninstall.phase = "uninstalling";
    uninstall.uninstall = [
      {
        path: f.configPath,
        beforeHash: createHash("sha256").update(current).digest("hex"),
        content: "# Original bytes\n",
      },
      {
        path: f.skillPath,
        beforeHash: createHash("sha256").update(readFileSync(f.skillPath)).digest("hex"),
        content: null,
      },
    ];
    writeFileSync(path, JSON.stringify(uninstall));
    writeFileSync(f.configPath, '# Original bytes\n[mcp_servers.recovery_edit]\ncommand = "keep"\n');
    f.setup.recover();
    expect(readFileSync(f.configPath, "utf8")).toContain('command = "keep"');
    expect(existsSync(f.skillPath)).toBe(false);
    expect(existsSync(f.setup.bindingPath)).toBe(false);
  });

  it.each(["qoder-cn", "workbuddy", "zcode", "dsh"] as const)(
    "%s installs with private binding and rolls back an interrupted installation byte-for-byte",
    (target) => {
      const f = fixture(target),
        paths = nativeSetupPaths(target, f.directory);
      mkdirSync(dirname(paths.configPath), { recursive: true });
      const setup = new NativeMcpConfiguration(target, f.state, paths);
      const original =
        target === "dsh"
          ? "# User configuration\r\n- id: test\r\n  name: existing\r\n"
          : target === "zcode"
            ? '{\r\n  // Existing server\r\n  "mcp":{"servers":{"example":{"type":"stdio","command":"keep"}}}\r\n}\r\n'
            : '{\r\n  // Existing server\r\n  "mcpServers":{"example":{"command":"keep"}}\r\n}\r\n';
      writeFileSync(paths.configPath, original);
      setup.install(f.connection);
      const installed = readFileSync(paths.configPath, "utf8");
      const env = { AGENTDECK_BINDING_FILE: setup.bindingPath, ELECTRON_RUN_AS_NODE: "1" };
      const command = f.connection.nodePath,
        args = [f.connection.shimPath];
      if (target === "dsh") {
        expect(installed).toContain(original);
        expect(parseYaml(installed)).toEqual([
          { id: "test", name: "existing" },
          {
            insert: [
              {
                id: "agentdeck-mcp",
                name: "@deepseek-ai/dsh-mcp-client",
                config: { serverName: "agent_hub", transport: "stdio", command, args, env },
              },
            ],
          },
        ]);
      } else {
        const parsed = parseJson(installed);
        const entries = target === "zcode" ? parsed.mcp.servers : parsed.mcpServers;
        expect(entries.example.command).toBe("keep");
        expect(installed).toContain("// Existing server");
        expect(entries.agent_hub).toEqual({
          command,
          args,
          env,
          ...(target === "zcode" ? { type: "stdio", enabled: true } : {}),
        });
      }
      expect(installed).not.toContain(f.connection.token);
      setup.uninstall();
      expect(readFileSync(paths.configPath, "utf8")).toBe(original);
      setup.install(f.connection);
      const journal = join(setup.directory, "manifest.json");
      const recorded = JSON.parse(readFileSync(journal, "utf8"));
      writeFileSync(journal, JSON.stringify({ ...recorded, phase: "installing" }));
      setup.recover();
      expect(readFileSync(paths.configPath, "utf8")).toBe(original);
      expect(existsSync(setup.bindingPath)).toBe(false);
    },
  );
  it.each([
    "",
    "# 现有注释",
    "[]",
    "[{id: keep}]",
    "[{id: keep}, # trailing\n]",
    "\uFEFF[{id: keep}, # 尾部\r\n]",
    "---\n# Empty YAML document\n...\n",
  ])("handles DSH patch form %s without losing bytes", (source) => {
    const f = fixture("dsh", source);
    expect(f.setup.install(f.connection).installed).toBe(true);
    expect(parseYaml(readFileSync(f.configPath, "utf8"))).toContainEqual({
      insert: [
        expect.objectContaining({
          id: "agentdeck-mcp",
          config: expect.objectContaining({ serverName: "agent_hub" }),
        }),
      ],
    });
    f.setup.uninstall();
    expect(readFileSync(f.configPath, "utf8")).toBe(source);
  });

  it.each([
    "- id: agentdeck-mcp\n  name: user-owned\n",
    "- insert:\n    - id: other\n      config: {serverName: agent_hub}\n",
    "- id: agentdeck-mcp\n- insert:\n    - config: {serverName: agent_hub}\n",
  ])("rejects a DSH registration already owned by another writer", (source) => {
    const f = fixture("dsh", source);
    expect(() => f.setup.install(f.connection)).toThrow(
      expect.objectContaining({ code: "SETUP_ENTRY_CONFLICT" }),
    );
    expect(readFileSync(f.configPath, "utf8")).toBe(source);
    expect(existsSync(f.setup.bindingPath)).toBe(false);
  });

  it("removes only the managed DSH block when an unrelated patch was appended", () => {
    const source = "\uFEFF# 用户配置\r\n- id: keep\r\n";
    const appended =
      "# Added after AgentDeck setup\r\n- insert:\r\n    - id: other\r\n      name: existing\r\n";
    const f = fixture("dsh", source);
    f.setup.install(f.connection);
    writeFileSync(f.configPath, appended, { flag: "a" });
    expect(f.setup.preview().installed).toBe(true);
    f.setup.uninstall();
    expect(readFileSync(f.configPath)).toEqual(Buffer.from(source + appended));
    expect(existsSync(f.setup.bindingPath)).toBe(false);
  });
});
