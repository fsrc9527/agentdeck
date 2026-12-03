import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { createMockRegistry } from "@agentdeck/adapters";
import { Store } from "../src/db/store.js";
import { Hub } from "../src/hub.js";
import { startServer } from "../src/server.js";
import { NativeMcpConfiguration } from "../src/setup/configuration.js";
import { writePrivateFile } from "../src/private-file.js";

it("keeps a native stdio client connected across token rotation and a complete Hub restart while enforcing closed bindings", async () => {
  const temporaryRoot = realpathSync(tmpdir()),
    directory = mkdtempSync(join(temporaryRoot, "agentdeck-setup-bridge-"));
  const runtimeFile = join(directory, "runtime.json"),
    setup = new NativeMcpConfiguration("codex", join(directory, "setup"), {
      configPath: join(directory, "config.toml"),
      skillPath: join(directory, "skills", "agent-hub", "SKILL.md"),
    });
  const instanceId = "mock:native-default",
    client = new Client({ name: "native-binding-acceptance", version: "1.0.0" });
  const servers: Array<Awaited<ReturnType<typeof startServer>>> = [];
  async function server() {
    const hub = new Hub(new Store(":memory:"), createMockRegistry(10));
    await hub.open({ agentType: "mock", instanceId, cwd: directory });
    hub.setRole(instanceId, "master");
    const worker = await hub.open({ agentType: "mock", cwd: directory }),
      server = await startServer(hub);
    servers.push(server);
    writePrivateFile(runtimeFile, JSON.stringify({ url: server.url }));
    return {
      hub,
      worker,
      server,
      connection: {
        instanceId,
        token: hub.registry.credentials(instanceId),
        runtimeFile,
        nodePath: process.execPath,
        shimPath: resolve("packages/hub-daemon/dist/agent-hub-mcp.mjs"),
      },
    };
  }
  try {
    const first = await server();
    setup.install(first.connection);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [first.connection.shimPath],
        env: { PATH: process.env.PATH ?? "", AGENTDECK_BINDING_FILE: setup.bindingPath },
        stderr: "pipe",
      }),
    );
    expect((await client.listTools()).tools).toHaveLength(9);
    const initial = await client.callTool({ name: "hub_list_agents", arguments: {} });
    expect(initial.isError).not.toBe(true);
    await first.hub.close(instanceId);
    setup.suspend("closed");
    await expect(client.listTools()).rejects.toThrow(/closed|offline/);
    await first.hub.open({ agentType: "mock", instanceId, cwd: directory });
    first.hub.setRole(instanceId, "master");
    setup.bind({ ...first.connection, token: first.hub.registry.credentials(instanceId) });
    expect((await client.listTools()).tools).toHaveLength(9);
    await first.server.close();
    const second = await server();
    setup.bind(second.connection);
    expect((await client.listTools()).tools).toHaveLength(9);
    const result = await client.callTool({
      name: "hub_dispatch",
      arguments: {
        instance_id: second.worker.instanceId,
        prompt: "AFTER_NATIVE_RECONNECT",
        wait_mode: "sync",
      },
    });
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as any).answer).toContain("AFTER_NATIVE_RECONNECT");
    setup.uninstall();
    await expect(client.listTools()).rejects.toThrow(/binding is unavailable/);
  } finally {
    await client.close();
    for (const server of servers.reverse()) await server.close();
    expect(dirname(realpathSync(directory))).toBe(temporaryRoot);
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 20000);
