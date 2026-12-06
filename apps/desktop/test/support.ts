import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "@playwright/test";

export async function launchDesktop(
  duration = 1500,
  options: {
    native?: boolean;
    isolateNativeConfig?: boolean;
    reuseDirectory?: string;
    prepare?: (directory: string) => void | Promise<void>;
  } = {},
) {
  const desktopRequire = createRequire(resolve("apps/desktop/package.json"));
  const temporaryRoot = realpathSync(tmpdir());
  const directory = options.reuseDirectory ?? mkdtempSync(join(temporaryRoot, "agentdeck-desktop-test-"));
  const cleanDirectory = () => {
    if (options.reuseDirectory) return;
    const target = realpathSync(directory);
    assert.equal(dirname(target), temporaryRoot);
    assert.ok(target.includes("agentdeck-desktop-test-"));
    rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  };
  try {
    await options.prepare?.(directory);
  } catch (error) {
    cleanDirectory();
    throw error;
  }
  const env = {
    ...process.env,
    AGENTDECK_DATA_DIR: directory,
    AGENTDECK_MOCK: options.native ? "0" : "1",
    AGENTDECK_MOCK_DELAY_MS: String(duration),
    AGENTDECK_DEBUG: "1",
  };
  if (options.isolateNativeConfig) env.AGENTDECK_NATIVE_CONFIG_HOME = join(directory, "native-home");
  delete env.ELECTRON_RUN_AS_NODE;
  let application;
  try {
    application = await _electron.launch({
      executablePath: desktopRequire("electron"),
      args: [resolve("apps/desktop")],
      env,
      timeout: 25000,
    });
  } catch (error) {
    cleanDirectory();
    throw error;
  }
  const processHandle = application.process();
  // Windows may start Electron through a launcher with a different PID.
  const hostPid = await application.evaluate(() => process.pid);
  let page, runtime;
  try {
    page = await application.firstWindow();
    await page.locator(".titlebar").waitFor({ state: "visible" });
    runtime = JSON.parse(readFileSync(join(directory, "runtime.json"), "utf8"));
  } catch (error) {
    try {
      if (processHandle.exitCode === null && processHandle.signalCode === null) await application.close();
    } finally {
      cleanDirectory();
    }
    throw error;
  }
  const sessions: Record<string, string>[] = [];
  async function admin(path: string, input?: unknown) {
    let response;
    try {
      response = await fetch(runtime.url + path, {
        method: input === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${runtime.adminToken}`,
          "Content-Type": "application/json",
          Connection: "close",
        },
        body: input === undefined ? undefined : JSON.stringify(input),
      });
    } catch (error) {
      const failure = error as Error & { cause?: { code?: string; message?: string } };
      throw new Error(
        `Desktop admin ${path}: ${failure.message}; ${failure.cause?.code ?? ""} ${failure.cause?.message ?? ""}`,
      );
    }
    const body = await response.json();
    assert.ok(response.ok, JSON.stringify(body));
    return body;
  }
  async function connectMaster(instanceId: string) {
    const credentials = await admin("/admin/credentials", { instanceId });
    const headers: Record<string, string> = {
      Authorization: `Bearer ${credentials.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    sessions.push(headers);
    let nextId = 1;
    async function rpc(method: string, params: unknown) {
      const response = await fetch(runtime.url + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
      });
      if (response.headers.get("mcp-session-id"))
        headers["mcp-session-id"] = response.headers.get("mcp-session-id")!;
      const body = await response.json();
      assert.ok(response.ok && !body.error, JSON.stringify(body));
      return body.result;
    }
    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "desktop-acceptance", version: "1.0.0" },
    });
    return {
      rpc,
      tool: async (name: string, args: unknown) => {
        const result = await rpc("tools/call", { name, arguments: args });
        assert.ok(!result.isError, JSON.stringify(result.structuredContent ?? result.content));
        return result.structuredContent;
      },
    };
  }
  async function close(options: { preserveDirectory?: boolean; requestedByWindow?: boolean } = {}) {
    for (const headers of sessions)
      await fetch(runtime.url + "/mcp", { method: "DELETE", headers }).catch(() => {});
    let hostAlive = true;
    try {
      process.kill(hostPid, 0);
    } catch {
      hostAlive = false;
    }
    if (hostAlive && !options.requestedByWindow) await application.close();
    const deadline = Date.now() + (options.requestedByWindow ? 15000 : 8000);
    while (Date.now() < deadline) {
      let alive = true;
      try {
        process.kill(runtime.pid, 0);
      } catch {
        alive = false;
      }
      if (options.requestedByWindow) {
        try {
          process.kill(hostPid, 0);
          hostAlive = true;
        } catch {
          hostAlive = false;
        }
      } else hostAlive = false;
      if (!alive && !hostAlive) {
        if (!options.preserveDirectory) cleanDirectory();
        return;
      }
      await delay(100);
    }
    // Retain a failed fixture instead of deleting files underneath a live Hub
    // and hiding the original lifecycle failure behind an EBUSY exception.
    throw new Error(
      `The test desktop or Hub (${hostPid}, ${runtime.pid}) remained running; retained ${directory}`,
    );
  }
  async function terminate() {
    const exited =
      processHandle.exitCode === null && processHandle.signalCode === null
        ? once(processHandle, "exit")
        : Promise.resolve();
    process.kill(hostPid, "SIGKILL");
    if (processHandle.pid !== hostPid && processHandle.exitCode === null && processHandle.signalCode === null)
      processHandle.kill("SIGKILL");
    await exited;
  }
  return { application, page, directory, hostPid, admin, connectMaster, close, terminate };
}
