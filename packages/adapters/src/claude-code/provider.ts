import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function libraryPath() {
  const root =
    process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support")
        : (process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"));
  return join(root, "Claude-3p", "configLibrary");
}

export function selectedProvider() {
  return (
    process.env.AGENTDECK_CLAUDE_CODE_PROVIDER ??
    (existsSync(join(libraryPath(), "_meta.json")) ? "cc-switch-desktop" : "cli")
  );
}

function desktopProfile(): Record<string, any> {
  try {
    const read = (name: string) =>
      JSON.parse(readFileSync(join(libraryPath(), name), "utf8").replace(/^\uFEFF/, ""));
    const id = read("_meta.json").appliedId;
    if (typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id)) return read(id + ".json");
  } catch {}
  throw new Error("Select an active Claude Desktop provider with Model Mapping in CC Switch.");
}

function gatewayDatabase() {
  return new DatabaseSync(join(homedir(), ".cc-switch", "cc-switch.db"), { readOnly: true });
}

export function desktopModelIds() {
  const profile = desktopProfile();
  return [
    ...new Set<string>(
      (Array.isArray(profile.inferenceModels) ? profile.inferenceModels : [])
        .map((entry: any) => (typeof entry === "string" ? entry : entry?.name))
        .filter((name: unknown) => typeof name === "string" && name),
    ),
  ];
}

export function providerEfforts(provider: string, model: string, advertised: string[]) {
  if (provider !== "cc-switch-desktop" || !advertised.length) return advertised;
  try {
    const database = gatewayDatabase();
    try {
      const row = database
        .prepare(
          "SELECT settings_config,meta FROM providers WHERE app_type='claude-desktop' AND is_current=1",
        )
        .get();
      const settings = JSON.parse(String(row?.settings_config ?? "{}"));
      const meta = JSON.parse(String(row?.meta ?? "{}"));
      const endpoint = URL.parse(settings.env?.ANTHROPIC_BASE_URL ?? "");
      const route = model.replace(/\s*\[1m\]$/i, "");
      const upstream = meta.claudeDesktopModelRoutes?.[route]?.model;
      if (
        meta.apiFormat === "anthropic" &&
        endpoint?.hostname === "api.deepseek.com" &&
        /^deepseek-(?:flash|v4-flash|v4-pro)$/.test(upstream ?? "")
      )
        return advertised.filter((level) => ["low", "high", "max"].includes(level));
    } finally {
      database.close();
    }
  } catch {}
  return advertised;
}

export function providerOptions(model?: string) {
  const provider = selectedProvider();
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: "agentdeck" };
  if (provider === "cli") return { env, model, settingSources: ["user"] as ["user"] };
  if (provider !== "cc-switch-desktop")
    throw new Error("Choose cli or cc-switch-desktop as the Claude Code provider.");
  const endpoint = URL.parse(desktopProfile().inferenceGatewayBaseUrl ?? "");
  if (
    !endpoint ||
    endpoint.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) ||
    !["/claude-desktop", "/claude-desktop/"].includes(endpoint.pathname) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error("CC Switch Desktop requires its local Model Mapping gateway.");
  const models = desktopModelIds();
  const selectedModel =
    model ?? models.find((name) => /^(anthropic\/)?claude-haiku-/.test(name)) ?? models[0];
  if (!selectedModel) throw new Error("No Claude Desktop model is configured.");
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  for (const key of Object.keys(env))
    if (/^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_|NO_PROXY$)/i.test(key)) delete env[key];
  const database = gatewayDatabase();
  try {
    const token = database
      .prepare("SELECT value FROM settings WHERE key='claude_desktop_gateway_token'")
      .get()?.value;
    if (typeof token !== "string" || !token.trim())
      throw new Error("CC Switch Desktop gateway authentication is unavailable.");
    env.ANTHROPIC_AUTH_TOKEN = token.trim();
  } finally {
    database.close();
  }
  env.NO_PROXY = [noProxy, "localhost", "127.0.0.1", "::1"].filter(Boolean).join(",");
  env.ANTHROPIC_BASE_URL = endpoint.origin + "/claude-desktop";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  return { env, model: selectedModel, settingSources: [] as [] };
}
