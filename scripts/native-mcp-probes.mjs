import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);

function watch(worker, redact) {
  let stderr = "",
    startupError;
  worker.child.stderr.setEncoding("utf8").on("data", (text) => {
    stderr = (stderr + text).slice(-4000);
  });
  worker.child.on("error", (error) => {
    startupError = error;
  });
  worker.child.stdin.on("error", (error) => {
    startupError = error;
  });
  const details = () => redact(stderr.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "").trim()).slice(-1600);
  return {
    details,
    exit: worker.exited.then(() => {
      throw new Error(
        startupError?.message ??
          `Native runtime exited (${worker.child.exitCode ?? worker.child.signalCode}).`,
      );
    }),
  };
}

export async function verifyDsh({
  control,
  preview,
  directory,
  environment,
  verifyLoaded,
  deadline,
  report,
}) {
  const desktop = (await control.discoverDesktops()).find((app) => app.agentType === "dsh");
  assert.ok(desktop?.executablePath, "The packaged DeepSeek Harness Desktop was not found.");
  const resources = join(dirname(desktop.executablePath), "resources");
  const bundle = join(resources, "app.asar", "dsh");
  const host = join(bundle, "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "index.js");
  const home = join(directory, "dsh-home"),
    profile = join(home, "profiles", "desktop");
  mkdirSync(profile, { recursive: true });
  // Use the installed desktop profile and its active patch in a fresh home.
  // The packaged Electron host runs concurrently with an existing GUI instance.
  for (const file of ["cordis.yml", "package.json", "pnpm-workspace.yaml", basename(preview.configPath)]) {
    const source = join(dirname(preview.configPath), file);
    if (existsSync(source)) copyFileSync(source, join(profile, file));
  }
  const worker = control.spawnManaged(
    desktop.executablePath,
    ["--expose-internals", host, bundle, profile, join(resources, "runtime", "primary-runtime")],
    profile,
    {
      ...environment,
      DSH_HOME: home,
      ELECTRON_RUN_AS_NODE: "1",
      PATH: join(resources, "runtime", "bin") + delimiter + (environment.PATH ?? ""),
    },
  );
  const probe = watch(worker, control.redactPublicText);
  worker.child.stdout.resume();
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, deadline(35000)]);
  report.nativeProbe = { runtime: "dsh-desktop-host", isolatedProfile: true, configPath: preview.configPath };
  try {
    await Promise.race([verifyLoaded(signal), probe.exit]);
  } catch (error) {
    throw new Error([error.message, probe.details()].filter(Boolean).join(" "));
  } finally {
    stop.abort();
    await worker.kill();
  }
}

export async function verifyQoder({
  control,
  preview,
  directory,
  environment,
  admin,
  verifyLoaded,
  deadline,
  report,
}) {
  const exe = (await admin("installations")).adapters.find(
    (adapter) => adapter.agentType === "qoder-cn",
  )?.executablePath;
  assert.ok(exe, "Qoder CN CLI is not installed.");
  let defaultConfig = false;
  try {
    const result = await execute(exe, ["mcp", "get", "agent_hub"], {
      cwd: directory,
      env: environment,
      windowsHide: true,
      timeout: 10000,
    });
    defaultConfig = result.stdout.includes(preview.bindingPath);
  } catch (error) {
    report.nativeConfigLookup = control
      .redactPublicText(String(error.stderr || error.message))
      .trim()
      .slice(0, 500);
  }
  report.nativeProbe = {
    runtime: "qoderclicn",
    configPath: preview.configPath,
    source: defaultConfig ? "user" : "--mcp-config",
  };
  const require = createRequire(resolve("packages/adapters/package.json"));
  const { query, qodercliAuth } = await import(
    pathToFileURL(require.resolve("@qodercn-ai/qodercn-agent-sdk")).href
  );
  const release = Promise.withResolvers(),
    abortController = new AbortController(),
    signal = deadline(35000);
  const stop = () => abortController.abort(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  let worker, probe;
  const execution = query({
    prompt: (async function* () {
      await release.promise;
    })(),
    options: {
      auth: qodercliAuth(),
      pathToQoderCLIExecutable: exe,
      abortController,
      cwd: directory,
      settingSources: ["user"],
      persistSession: false,
      ...(!defaultConfig ? { strictMcpConfig: true, extraArgs: { "mcp-config": preview.configPath } } : {}),
      spawnQoderCLIProcess(options) {
        const configFlag = options.args.indexOf("--mcp-config");
        report.nativeProbe.explicitConfigFile =
          configFlag >= 0 && options.args[configFlag + 1] === preview.configPath;
        worker = control.spawnManaged(options.command, options.args, options.cwd ?? directory, options.env);
        probe = watch(worker, control.redactPublicText);
        void probe.exit.catch(() => {});
        return worker.child;
      },
    },
  });
  try {
    await execution.initializationResult();
    for (;;) {
      signal.throwIfAborted();
      const servers = await execution.mcpServerStatus().catch((error) => {
        if (error.message !== "MCP client manager is not available in this session") throw error;
        report.nativeControlError = error.message;
        return [];
      });
      const status = servers.find((server) => server.name === "agent_hub");
      const error = status?.error;
      report.nativeMcpStatus = {
        status: status?.status ?? "missing",
        error: error ? control.redactPublicText(error) : undefined,
      };
      if (status?.status === "connected") break;
      if (["failed", "disabled", "needs-auth"].includes(status?.status)) {
        throw new Error(`Qoder CN MCP status: ${status.status}${error ? ". " + error : ""}`);
      }
      await delay(200, undefined, { signal });
    }
    await verifyLoaded(signal);
  } catch (error) {
    throw new Error([error.message, report.nativeControlError, probe?.details()].filter(Boolean).join(" "));
  } finally {
    signal.removeEventListener("abort", stop);
    release.resolve();
    abortController.abort();
    try {
      await Promise.resolve(execution.close());
    } finally {
      await worker?.kill();
    }
  }
}

export async function verifyZCode({ control, directory, preview, verifyLoaded, deadline, report }) {
  const rpc = await control.startZCodeRuntime(directory),
    stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, deadline(45000)]);
  const workspace = { workspacePath: directory, workspaceKey: directory };
  report.nativeProbe = { runtime: "ZCode app-server", configPath: preview.configPath, operation: "mcp/list" };
  try {
    await Promise.race([
      verifyLoaded(signal),
      rpc.request("mcp/list", { workspace, mode: "connect" }, signal).then(async (result) => {
        const entry = result.statuses?.agent_hub;
        report.nativeMcpStatus = Object.fromEntries(
          Object.entries(result.statuses ?? {}).map(([name, server]) => [
            name,
            {
              status: server.status,
              toolCount: server.toolCount,
              error: server.error ? control.redactPublicText(String(server.error)) : undefined,
            },
          ]),
        );
        assert.equal(entry?.status, "connected", "ZCode did not connect agent_hub from its user config.");
        await verifyLoaded(signal);
      }),
    ]);
  } finally {
    stop.abort();
    await rpc.close();
  }
}

export async function verifyWorkBuddy({
  control,
  preview,
  directory,
  environment,
  admin,
  actor,
  verifyLoaded,
  deadline,
  report,
  checked,
}) {
  try {
    const wb = await control.findWorkBuddy();
    assert.ok(wb, "The installed WorkBuddy runtime was not found.");
    const component = join(
      dirname(wb.command),
      "resources",
      "app.asar",
      "node_modules",
      "@genie",
      "agent-harness",
      "cli",
      "dist-server",
      "component-user-mcp.cjs",
    );
    const read =
      "require(process.env.AGENTDECK_PROBE_COMPONENT).readUserMcp({cwd:process.cwd(),environment:process.env}).then(value=>{ process.exitCode=JSON.stringify(value).includes('agent_hub')?0:2; }).catch(error=>{ console.error(error.message); process.exitCode=3; })";
    const env = {
      ...environment,
      ELECTRON_RUN_AS_NODE: "1",
      CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
      WORKBUDDY_DATA_FOLDER_NAME: ".workbuddy",
      WORKBUDDY_CONFIG_DIR: dirname(preview.configPath),
      CODEBUDDY_CONFIG_DIR: dirname(preview.configPath),
      AGENTDECK_PROBE_COMPONENT: component,
      CODEBUDDY_DISABLE_IDE: "1",
      CODEBUDDY_DISABLE_CRON: "1",
      CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CODEBUDDY_DISABLE_PRODUCT_CACHE: "1",
      CODEBUDDY_API_KEY_HELPER_DISABLED: "1",
      DISABLE_AUTOUPDATER: "1",
      ACC_PRODUCT_CONFIG_PATH: wb.product,
    };
    const options = { cwd: directory, env, windowsHide: true, timeout: 20000 };
    await execute(wb.command, ["-e", read], options);
    checked("workbuddy_user_mcp_descriptor_read");
    const { stdout } = await execute(wb.command, [wb.cli, "mcp", "list"], options);
    assert.match(stdout, /agent_hub/);
    checked("codebuddy_native_mcp_list");

    report.nativeProbe = {
      runtime: "WorkBuddy bundled CodeBuddy CLI",
      configPath: preview.configPath,
      operation: "stream-json initialize",
    };
    const worker = control.spawnManaged(
      wb.command,
      [
        wb.cli,
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--setting-sources",
        "user",
        "--permission-mode",
        "plan",
        "--settings",
        '{"disableAllHooks":true}',
        "--strict-mcp-config",
        "--mcp-config",
        preview.configPath,
      ],
      directory,
      env,
    );
    const probe = watch(worker, control.redactPublicText),
      lines = createInterface({ input: worker.child.stdout });
    const stop = new AbortController();
    lines.on("line", (line) => {
      try {
        const message = JSON.parse(line);
        if (message.type !== "control_response" || message.response?.request_id !== "agentdeck-mcp-probe")
          return;
        const response = message.response;
        if (response.subtype === "error")
          stop.abort(new Error(String(response.error ?? "WorkBuddy rejected initialization.")));
      } catch {
        /* The CLI also emits ordinary startup text. */
      }
    });
    try {
      worker.child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: "agentdeck-mcp-probe",
          request: { subtype: "initialize" },
        }) + "\n",
      );
      const signal = AbortSignal.any([stop.signal, deadline(20000)]);
      await Promise.race([verifyLoaded(signal), probe.exit]);
    } catch (error) {
      throw new Error([error.message, probe.details()].filter(Boolean).join(" "));
    } finally {
      stop.abort();
      lines.close();
      await worker.kill();
    }
  } catch (error) {
    try {
      await admin("capabilities", { instanceId: actor.instanceId, refresh: true });
      checked("workbuddy_worker_capabilities");
    } catch (failure) {
      report.workerDiagnostic = control.redactPublicText(failure.message);
    }
    throw error;
  }
}
