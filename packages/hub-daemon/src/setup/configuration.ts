import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse as parseJson, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import type { HubMcpConnectionInfo } from "@agentdeck/adapters";
import { hubMcpToolPolicy } from "@agentdeck/adapters/codex/mcp-policy";
import { HubError, type NativeSetupTarget } from "@agentdeck/protocol";
import { writePrivateFile } from "../private-file.js";
import { hubSkill } from "./skill.js";
import { dshEntry, insertDshEntry, type DshMcpEntry } from "./dsh.js";

type StdioEntry = {
  type?: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
  tools?: typeof hubMcpToolPolicy;
  enabled?: true;
};
type OpenCodeEntry = { type: "local"; command: string[]; environment: Record<string, string> };
type Entry = StdioEntry | OpenCodeEntry | DshMcpEntry;
interface ManagedFile {
  path: string;
  beforeHash: string | null;
  backup: string;
  afterHash: string;
}
interface Removal {
  path: string;
  beforeHash: string;
  content: string | null;
}
interface Manifest {
  schema: 1;
  target: NativeSetupTarget;
  phase: "installing" | "installed" | "uninstalling";
  instanceId: string;
  entry: Entry;
  files: ManagedFile[];
  block?: string;
  installedAt: string;
  uninstall?: Removal[];
}
interface SetupPaths {
  configPath: string;
  configPaths?: string[];
  skillPath?: string;
  claudeDesktopCandidates?: string[];
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = (text: string | null) => (text === null ? null : hash(text));
function sameEntry(actual: unknown, expected: Entry) {
  return actual !== undefined && isDeepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}
function read(path: string) {
  try {
    if (lstatSync(path).isSymbolicLink())
      throw new HubError("SETUP_LINKED_FILE", "原生配置或备份是符号链接，请检查实际路径。");
    const bytes = readFileSync(path);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes))
      throw new HubError("SETUP_CONFIG_ENCODING", "配置文件必须使用 UTF-8。");
    return text;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function nativeSetupPaths(target: NativeSetupTarget, home?: string): SetupPaths {
  const root = home ?? homedir();
  if (target === "claude-code") {
    const local = join(
      home ? join(root, "AppData", "Local") : (process.env.LOCALAPPDATA ?? join(root, "AppData", "Local")),
      "Claude",
      "claude_desktop_config.json",
    );
    const roaming = join(
      home ? join(root, "AppData", "Roaming") : (process.env.APPDATA ?? join(root, "AppData", "Roaming")),
      "Claude",
      "claude_desktop_config.json",
    );
    const existing = [...new Set([local, roaming])].filter((path) => existsSync(path));
    const desktop = existing.length
      ? existing
      : [process.platform === "win32" && !existsSync(dirname(local)) ? roaming : local];
    return {
      configPath: desktop[0]!,
      configPaths: [...desktop, join(root, ".claude.json")],
      claudeDesktopCandidates: [local, roaming],
    };
  }
  if (target === "opencode") {
    const base = (!home && process.env.XDG_CONFIG_HOME) || join(root, ".config");
    return { configPath: join(base, "opencode", "opencode.jsonc") };
  }
  if (target === "qoder-cn") return { configPath: join(root, ".qoder-cn", "mcp.json") };
  if (target === "zcode") return { configPath: join(root, ".zcode", "cli", "config.json") };
  if (target === "workbuddy") {
    const directory = home
      ? join(root, ".workbuddy")
      : process.env.WORKBUDDY_CONFIG_DIR || join(root, ".workbuddy");
    const candidates = [
      join(directory, ".mcp.json"),
      join(directory, "mcp.json"),
      join(directory, ".codebuddy.json"),
    ];
    return { configPath: candidates.find((path) => existsSync(path)) ?? candidates[0]! };
  }
  if (target === "dsh") {
    const directory = home ? join(root, ".dsh") : process.env.DSH_HOME || join(root, ".dsh");
    return { configPath: join(directory, "profiles", "desktop", "cordis.patch.yml") };
  }
  const base =
    target === "codex"
      ? (!home && process.env.CODEX_HOME) || join(root, ".codex")
      : join(root, ".gemini", "config");
  return {
    configPath: join(base, target === "codex" ? "config.toml" : "mcp_config.json"),
    skillPath: join(base, "skills", "agent-hub", "SKILL.md"),
  };
}
function serverPath(target: NativeSetupTarget) {
  return target === "opencode" || target === "zcode"
    ? ["mcp", "servers"]
    : [target === "codex" ? "mcp_servers" : "mcpServers"];
}
function configuredEntry(target: NativeSetupTarget, text: string | null): unknown {
  try {
    const errors: ParseError[] = [];
    const plain = (text ?? "").replace(/^\uFEFF/, "");
    if (target === "dsh") return dshEntry(plain);
    let value: any =
      target === "codex"
        ? parseToml(plain)
        : parseJson(plain.trim() ? plain : "{}", errors, { allowTrailingComma: true });
    if (errors.length || !value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid configuration root.");
    for (const key of serverPath(target)) {
      value = value[key];
      if (value === undefined) return undefined;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Invalid MCP server table.");
    }
    return value.agent_hub;
  } catch (error) {
    if (error instanceof HubError) throw error;
    throw new HubError("SETUP_CONFIG_INVALID", "MCP 配置格式无效，请检查原生应用的配置。");
  }
}
function tomlBlock(entry: StdioEntry, id: string) {
  const tools = Object.entries(entry.tools ?? {})
    .map(
      ([name, policy]) =>
        "\n[mcp_servers.agent_hub.tools." +
        name +
        "]\napproval_mode = " +
        JSON.stringify(policy.approval_mode) +
        "\n",
    )
    .join("");
  return (
    "# >>> AgentDeck agent_hub " +
    id +
    "\n[mcp_servers.agent_hub]\ncommand = " +
    JSON.stringify(entry.command) +
    "\nargs = " +
    JSON.stringify(entry.args) +
    "\n\n[mcp_servers.agent_hub.env]\n" +
    Object.entries(entry.env)
      .map(([key, value]) => key + " = " + JSON.stringify(value))
      .join("\n") +
    "\n" +
    tools +
    "# <<< AgentDeck agent_hub " +
    id +
    "\n"
  );
}
function editJson(target: NativeSetupTarget, text: string | null, entry: Entry | undefined) {
  const source = text ?? "",
    bom = source.startsWith("\uFEFF") ? "\uFEFF" : "",
    plain = source.slice(bom.length);
  return (
    bom +
    applyEdits(
      plain.trim() ? plain : "{}\n",
      modify(plain.trim() ? plain : "{}\n", [...serverPath(target), "agent_hub"], entry, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: source.includes("\r\n") ? "\r\n" : "\n" },
      }),
    )
  );
}

/** One binding can own multiple native files. The journal commits or restores the whole batch. */
export class NativeMcpConfiguration {
  readonly configPath: string;
  readonly configPaths: string[];
  readonly skillPath?: string;
  readonly directory: string;
  readonly bindingPath: string;
  private readonly manifestPath: string;

  constructor(
    readonly target: NativeSetupTarget,
    stateDirectory: string,
    paths = nativeSetupPaths(target),
  ) {
    this.directory = resolve(stateDirectory, target);
    this.bindingPath = join(this.directory, "binding.json");
    this.manifestPath = join(this.directory, "manifest.json");
    const defaults = (paths.configPaths ?? [paths.configPath]).map((path) => resolve(path));
    let configPaths = defaults;
    if (target === "claude-code" && paths.claudeDesktopCandidates) {
      // An official installer can create the other Desktop location after
      // registration. Recover the exact batch the manifest originally owned.
      try {
        const files = JSON.parse(read(this.manifestPath) ?? "null")?.files as ManagedFile[] | undefined;
        const prior = files?.map((file) => file.path);
        const allowed = paths.claudeDesktopCandidates.map((path) => resolve(path));
        if (
          prior &&
          prior.length >= 2 &&
          prior.length <= 3 &&
          new Set(prior).size === prior.length &&
          prior.at(-1) === defaults.at(-1) &&
          prior.slice(0, -1).every((path) => allowed.includes(path))
        )
          configPaths = prior;
      } catch {
        /* The manifest is strictly validated before any write. */
      }
    }
    this.configPaths = configPaths;
    this.configPath = configPaths[0]!;
    this.skillPath = paths.skillPath ? resolve(paths.skillPath) : undefined;
  }
  private manifest(): Manifest | null {
    const text = read(this.manifestPath);
    if (text === null) return null;
    try {
      const manifest: Manifest = JSON.parse(text);
      const paths = this.skillPath ? [...this.configPaths, this.skillPath] : this.configPaths;
      if (
        manifest.schema !== 1 ||
        manifest.target !== this.target ||
        !["installing", "installed", "uninstalling"].includes(manifest.phase) ||
        !Array.isArray(manifest.files) ||
        manifest.files.length !== paths.length ||
        typeof manifest.instanceId !== "string" ||
        !manifest.files.every(
          (file, index) =>
            file.path === paths[index] &&
            dirname(resolve(file.backup)) === join(this.directory, "backups") &&
            /^[a-f\d-]+-(?:config(?:-\d+)?|skill)\.txt$/i.test(basename(file.backup)) &&
            /^[a-f\d]{64}$/.test(file.afterHash) &&
            (file.beforeHash === null || /^[a-f\d]{64}$/.test(file.beforeHash)),
        )
      )
        throw new Error();
      return manifest;
    } catch {
      throw new HubError("SETUP_STATE_INVALID", "协作总线的恢复记录无效，请保留私有备份目录。");
    }
  }
  boundInstanceId() {
    this.recover();
    return this.manifest()?.instanceId ?? null;
  }
  preview() {
    this.recover();
    const manifest = this.manifest();
    let conflict: string | null = null;
    try {
      if (manifest) this.assertOwned(manifest);
      else if (this.configPaths.some((path) => configuredEntry(this.target, read(path)) !== undefined))
        conflict = "已有其他 agent_hub 登记。";
      else if (this.skillPath && read(this.skillPath) !== null) conflict = "已有其他 agent-hub 技能。";
    } catch (error) {
      conflict = (error as Error).message;
    }
    return {
      target: this.target,
      installed: Boolean(manifest),
      instanceId: manifest?.instanceId ?? null,
      configPath: this.configPath,
      configPaths: this.configPaths,
      skillPath: this.skillPath,
      bindingPath: this.bindingPath,
      backupDirectory: join(this.directory, "backups"),
      conflict,
    };
  }
  private entry(connection: Pick<HubMcpConnectionInfo, "nodePath" | "shimPath">): Entry {
    const env = { AGENTDECK_BINDING_FILE: this.bindingPath, ELECTRON_RUN_AS_NODE: "1" };
    if (this.target === "opencode")
      return { type: "local", command: [connection.nodePath, connection.shimPath], environment: env };
    if (this.target === "dsh")
      return {
        id: "agentdeck-mcp",
        name: "@deepseek-ai/dsh-mcp-client",
        config: {
          serverName: "agent_hub",
          transport: "stdio",
          command: connection.nodePath,
          args: [connection.shimPath],
          env,
        },
      };
    if (this.target === "zcode")
      return { type: "stdio", command: connection.nodePath, args: [connection.shimPath], env, enabled: true };
    return {
      command: connection.nodePath,
      args: [connection.shimPath],
      env,
      ...(this.target === "codex"
        ? { tools: hubMcpToolPolicy }
        : this.target === "claude-code"
          ? { type: "stdio" }
          : {}),
    };
  }
  install(connection: HubMcpConnectionInfo) {
    this.recover();
    const previous = this.manifest(),
      entry = this.entry(connection);
    if (previous) {
      this.assertOwned(previous);
      if (!isDeepStrictEqual(previous.entry, entry))
        throw new HubError("SETUP_UPDATE_REQUIRED", "协作工具启动路径已变更，请卸载旧登记后重新启用。");
      this.bind(connection);
      return this.preview();
    }
    const id = randomUUID();
    let block = this.target === "codex" ? tomlBlock(entry as StdioEntry, id) : undefined;
    const configs = this.configPaths.map((path) => {
      const before = read(path);
      if (configuredEntry(this.target, before) !== undefined)
        throw new HubError("SETUP_ENTRY_CONFLICT", "已有其他 agent_hub 登记。");
      let output: string;
      if (this.target === "dsh") ({ block, output } = insertDshEntry(before, entry as DshMcpEntry, id));
      else
        output = block
          ? (before ?? "") + (before && !before.endsWith("\n") ? "\n" : "") + "\n" + block
          : editJson(this.target, before, entry);
      if (!sameEntry(configuredEntry(this.target, output), entry))
        throw new HubError("SETUP_CONFIG_INVALID", "生成的 MCP 配置未通过校验。");
      return { path, before, output };
    });
    if (this.skillPath && read(this.skillPath) !== null)
      throw new HubError("SETUP_SKILL_CONFLICT", "已有其他 agent-hub 技能。");
    const changes = this.skillPath
      ? [...configs, { path: this.skillPath, before: null, output: hubSkill }]
      : configs;
    const files = changes.map(({ path, before, output }, index) => {
      const backup = join(this.directory, "backups", id + "-config-" + index + ".txt");
      if (before !== null) writePrivateFile(backup, before);
      return { path, beforeHash: digest(before), afterHash: hash(output), backup };
    });
    const manifest: Manifest = {
      schema: 1,
      target: this.target,
      phase: "installing",
      instanceId: connection.instanceId,
      entry,
      files,
      block,
      installedAt: new Date().toISOString(),
    };
    this.save(manifest);
    try {
      this.writeBinding(connection);
      for (const [index, { path, output }] of changes.entries()) {
        if (digest(read(path)) !== files[index]!.beforeHash)
          throw new HubError("SETUP_CONFIG_CHANGED", "配置在安装过程中发生变化，请重试。");
        writePrivateFile(path, output);
      }
      manifest.phase = "installed";
      this.save(manifest);
    } catch (error) {
      this.recover();
      throw error;
    }
    return this.preview();
  }
  private save(manifest: Manifest) {
    writePrivateFile(this.manifestPath, JSON.stringify(manifest));
  }
  private assertOwned(manifest: Manifest) {
    const valid = this.configPaths.every((path) => {
      const config = read(path);
      return (
        sameEntry(configuredEntry(this.target, config), manifest.entry) &&
        (!manifest.block || config?.includes(manifest.block))
      );
    });
    const skill = this.skillPath && manifest.files.at(-1);
    if (!valid || (skill && digest(read(skill.path)) !== skill.afterHash))
      throw new HubError("SETUP_CONFIG_CHANGED", "Managed MCP entry or skill changed outside AgentDeck.");
  }
  bind(connection: HubMcpConnectionInfo) {
    const manifest = this.manifest();
    if (!manifest || manifest.phase !== "installed")
      throw new HubError("SETUP_NOT_INSTALLED", "请先启用协作总线。");
    this.assertOwned(manifest);
    this.writeBinding(connection);
    if (manifest.instanceId !== connection.instanceId) {
      manifest.instanceId = connection.instanceId;
      this.save(manifest);
    }
  }
  suspend(state: "closed" | "off" | "offline") {
    const manifest = this.manifest();
    if (manifest)
      writePrivateFile(
        this.bindingPath,
        JSON.stringify({ schema: 1, target: this.target, instanceId: manifest.instanceId, state }),
      );
  }
  private writeBinding(connection: HubMcpConnectionInfo) {
    writePrivateFile(
      this.bindingPath,
      JSON.stringify({
        schema: 1,
        target: this.target,
        state: "connected",
        instanceId: connection.instanceId,
        token: connection.token,
        runtimeFile: connection.runtimeFile,
      }),
    );
  }
  private original(file: ManagedFile) {
    const value = file.beforeHash === null ? null : read(file.backup);
    if (digest(value) !== file.beforeHash)
      throw new HubError("SETUP_BACKUP_INVALID", "协作总线备份已丢失或发生改动。");
    return value;
  }
  private replace(path: string, content: string | null) {
    if (content === null) rmSync(path, { force: true });
    else writePrivateFile(path, content);
  }
  recover() {
    const manifest = this.manifest();
    if (!manifest || manifest.phase === "installed") return;
    if (manifest.phase === "installing") {
      for (const file of [...manifest.files].reverse()) {
        const seen = digest(read(file.path));
        if (seen === file.beforeHash) continue;
        if (seen !== file.afterHash)
          throw new HubError("SETUP_RECOVERY_CONFLICT", "安装中断后配置发生变化，请检查备份。");
        this.replace(file.path, this.original(file));
      }
    } else {
      const files = manifest.uninstall;
      if (
        !Array.isArray(files) ||
        files.length !== manifest.files.length ||
        files.some(
          (file, index) =>
            !file ||
            file.path !== manifest.files[index]?.path ||
            typeof file.beforeHash !== "string" ||
            !/^[a-f\d]{64}$/.test(file.beforeHash) ||
            (file.content !== null && typeof file.content !== "string"),
        )
      ) {
        throw new HubError("SETUP_STATE_INVALID", "协作总线的卸载记录与配置路径不一致。");
      }
      for (const file of files) {
        const current = read(file.path);
        if (
          digest(current) === digest(file.content) ||
          (this.configPaths.includes(file.path) && configuredEntry(this.target, current) === undefined)
        )
          continue;
        if (digest(current) !== file.beforeHash)
          throw new HubError("SETUP_RECOVERY_CONFLICT", "卸载中断后配置发生变化，请检查备份。");
        this.replace(file.path, file.content);
      }
    }
    rmSync(this.bindingPath, { force: true });
    rmSync(this.manifestPath, { force: true });
    if (this.skillPath) {
      try {
        rmdirSync(dirname(this.skillPath));
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
  }
  uninstall() {
    this.recover();
    const manifest = this.manifest();
    if (!manifest) return { removed: false };
    this.assertOwned(manifest);
    manifest.uninstall = manifest.files.map((file) => {
      const current = read(file.path)!;
      const unchanged = hash(current) === file.afterHash;
      let content = unchanged ? this.original(file) : null;
      if (!unchanged) {
        if (manifest.block) content = current.replace(manifest.block, "");
        else {
          const original = this.original(file);
          const installed = editJson(this.target, original, manifest.entry).replace(/^\uFEFF/, "");
          // Native clients can reformat strict JSON on startup. Restore the
          // backup when the only change was serialization. JSONC comments
          // added by the user always take the targeted removal path.
          let reformatted = false;
          try {
            reformatted = isDeepStrictEqual(JSON.parse(current.replace(/^\uFEFF/, "")), parseJson(installed));
          } catch {}
          content = reformatted ? original : editJson(this.target, current, undefined);
        }
      }
      return { path: file.path, beforeHash: hash(current), content };
    });
    manifest.phase = "uninstalling";
    this.save(manifest);
    this.suspend("offline");
    this.recover();
    return { removed: true, configPaths: this.configPaths, skillPath: this.skillPath };
  }
}
