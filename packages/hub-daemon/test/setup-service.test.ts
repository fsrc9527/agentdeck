import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { AdapterRegistry, createMockRegistry, MockAdapter, type AgentAdapter } from "@agentdeck/adapters";
import { Store } from "../src/db/store.js";
import { Hub } from "../src/hub.js";
import { startServer } from "../src/server.js";
import { writePrivateFile } from "../src/private-file.js";
import { nativeSetupTargets } from "@agentdeck/protocol";

it("binds only matching opened instances, updates roles and reopened credentials, observes the real stdio connection and suspends on shutdown", async () => {
  const root = realpathSync(tmpdir()),
    directory = mkdtempSync(join(root, "agentdeck-setup-service-")),
    runtimeFile = join(directory, "runtime.json");
  const native = new MockAdapter(10),
    adapter: AgentAdapter = {
      agentType: "codex",
      detectInstallation: () => native.detectInstallation(),
      discoverCapabilities: () => native.discoverCapabilities(),
      startTurn: (request, emit) => native.startTurn(request, emit),
      cancelTurn: () => native.cancelTurn(),
    };
  const hub = new Hub(new Store(":memory:"), new AdapterRegistry([adapter, new MockAdapter()]), {
    hubConfig: {
      runtimeFile,
      nodePath: process.execPath,
      shimPath: resolve("packages/hub-daemon/dist/agent-hub-mcp.mjs"),
    },
    nativeSetup: { directory, home: join(directory, "profile") },
  });
  const server = await startServer(hub),
    client = new Client({ name: "native-setup-service-acceptance", version: "1.0.0" });
  writePrivateFile(runtimeFile, JSON.stringify({ url: server.url }));
  try {
    const wrong = await hub.open({ agentType: "mock", cwd: directory }),
      actor = await hub.open({ agentType: "codex", cwd: directory });
    await expect(
      hub.admin("setup_install", { target: "codex", instanceId: wrong.instanceId }),
    ).rejects.toMatchObject({ code: "SETUP_INSTANCE_MISMATCH" });
    await expect(
      hub.admin("setup_install", { target: "codex", instanceId: actor.instanceId }),
    ).rejects.toMatchObject({ code: "SETUP_ROLE_REQUIRED" });
    hub.setRole(actor.instanceId, "master");
    const installed = await hub.admin("setup_install", { target: "codex", instanceId: actor.instanceId });
    expect(installed).toMatchObject({
      installed: true,
      connectionStatus: "connected",
      runtime: { state: "reload_required" },
    });
    const first = JSON.parse(readFileSync(installed.bindingPath, "utf8"));
    expect(JSON.stringify(installed)).not.toContain(first.token);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve("packages/hub-daemon/dist/agent-hub-mcp.mjs")],
        env: { PATH: process.env.PATH ?? "", AGENTDECK_BINDING_FILE: installed.bindingPath },
        stderr: "pipe",
      }),
    );
    await client.listTools();
    await expect.poll(() => hub.setup!.preview("codex").runtime?.state).toBe("connected");
    hub.setRole(actor.instanceId, "off");
    expect(JSON.parse(readFileSync(installed.bindingPath, "utf8"))).not.toHaveProperty("token");
    await expect(client.listTools()).rejects.toThrow(/Enable Read-Only or Master/);
    await hub.close(actor.instanceId);
    expect(hub.setup!.preview("codex").connectionStatus).toBe("closed");
    await hub.open({ agentType: "codex", cwd: directory, instanceId: actor.instanceId });
    hub.setRole(actor.instanceId, "master");
    const second = JSON.parse(readFileSync(installed.bindingPath, "utf8"));
    expect(second.token).not.toBe(first.token);
    expect((await client.listTools()).tools).toHaveLength(9);
    await expect.poll(() => hub.setup!.preview("codex").verifiedAt).toBeTruthy();
    hub.setup!.dispose();
    expect(JSON.parse(readFileSync(installed.bindingPath, "utf8"))).toMatchObject({ state: "offline" });
    await expect(client.listTools()).rejects.toThrow(/offline/);
    await hub.admin("setup_uninstall", { target: "codex" });
  } finally {
    await client.close();
    await server.close();
    expect(dirname(realpathSync(directory))).toBe(root);
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 15000);

it("sets Master and read-only roles on all eight Desktop types", async () => {
  const mock = new MockAdapter(1);
  const adapters = nativeSetupTargets.map((agentType) => ({
    agentType,
    detectInstallation: () => mock.detectInstallation(),
    discoverCapabilities: () => mock.discoverCapabilities(),
    startTurn: (
      request: Parameters<AgentAdapter["startTurn"]>[0],
      emit: Parameters<AgentAdapter["startTurn"]>[1],
    ) => mock.startTurn(request, emit),
    cancelTurn: () => mock.cancelTurn(),
  }));
  const hub = new Hub(new Store(":memory:"), new AdapterRegistry(adapters));
  try {
    for (const agentType of nativeSetupTargets) {
      const actor = await hub.open({ agentType, cwd: process.cwd() });
      expect(hub.setRole(actor.instanceId, "master").hubRole).toBe("master");
      expect(hub.setRole(actor.instanceId, "read_only").hubRole).toBe("read_only");
    }
    expect(hub.state().agents).toHaveLength(8);
  } finally {
    await hub.dispose();
  }
});

it("reclaims more than one hundred closed MCP sessions instead of reaching the live connection limit", async () => {
  const hub = new Hub(new Store(":memory:"), createMockRegistry(1)),
    server = await startServer(hub);
  try {
    for (let index = 0; index < 110; index++) {
      const actor = await hub.open({
        agentType: "mock",
        instanceId: "mock:rotating-native-client",
        cwd: process.cwd(),
      });
      hub.setRole(actor.instanceId, "master");
      const response = await fetch(server.url + "/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + hub.registry.credentials(actor.instanceId),
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "connection-reclamation", version: "1.0.0" },
          },
        }),
      });
      expect(response.ok).toBe(true);
      expect((await response.json()).result.serverInfo.name).toBe("agent-hub");
      await hub.close(actor.instanceId);
    }
  } finally {
    await server.close();
  }
}, 15000);

it("validates a native bus only once a client has listed its tools", async () => {
  const root = realpathSync(tmpdir()),
    directory = mkdtempSync(join(root, "agentdeck-setup-ready-"));
  const finished = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>(),
    native = new MockAdapter(1);
  const adapter: AgentAdapter = {
    agentType: "antigravity",
    detectInstallation: () => native.detectInstallation(),
    discoverCapabilities: () => native.discoverCapabilities(),
    startTurn: (request, emit) => native.startTurn(request, emit),
    cancelTurn: () => native.cancelTurn(),
    refreshHubMcp: async (removed) => {
      if (removed) return { state: "removed", message: "Removed", checkedAt: new Date().toISOString() };
      entered.resolve();
      await finished.promise;
      return { state: "connected", toolCount: 9, message: "Loaded", checkedAt: new Date().toISOString() };
    },
  };
  const hub = new Hub(new Store(":memory:"), new AdapterRegistry([adapter]), {
    hubConfig: {
      runtimeFile: join(directory, "runtime.json"),
      nodePath: process.execPath,
      shimPath: "shim.mjs",
    },
    nativeSetup: { directory, home: join(directory, "profile") },
  });
  try {
    const actor = await hub.open({ agentType: "antigravity", cwd: directory });
    hub.setRole(actor.instanceId, "master");
    const installing = hub.admin("setup_install", { target: "antigravity", instanceId: actor.instanceId });
    await entered.promise;
    hub.setup!.clientConnected("native-client", actor.instanceId);
    expect(hub.setup!.preview("antigravity").verifiedAt).toBeUndefined();
    hub.setup!.clientReadTools(actor.instanceId);
    expect(hub.setup!.preview("antigravity").verifiedAt).toBeTruthy();
    finished.resolve();
    await installing;
    expect(hub.setup!.preview("antigravity").runtime?.state).toBe("connected");
    hub.setup!.clientConnected("same-native-client", actor.instanceId);
    expect(hub.setup!.preview("antigravity").runtime?.toolCount).toBe(9);
    await hub.admin("setup_reload", { target: "antigravity" });
    expect(hub.setup!.preview("antigravity").runtime?.toolCount).toBe(9);
    hub.setRole(actor.instanceId, "off");
    expect(hub.setup!.preview("antigravity").verifiedAt).toBeUndefined();
    await hub.admin("setup_uninstall", { target: "antigravity" });
  } finally {
    finished.resolve();
    await hub.dispose();
    expect(dirname(realpathSync(directory))).toBe(root);
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 15000);
