import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { nativeControl } from "./native-control.mjs";
import { verifyDsh, verifyQoder, verifyWorkBuddy, verifyZCode } from "./native-mcp-probes.mjs";

const { values } = parseArgs({
  options: { agent: { type: "string" }, "self-dispatch": { type: "boolean" } },
});
const selfDispatch = values["self-dispatch"] === true;
const probes = { dsh: verifyDsh, "qoder-cn": verifyQoder, zcode: verifyZCode, workbuddy: verifyWorkBuddy };
const targets = ["codex", "antigravity", "claude-code", "opencode", ...Object.keys(probes)];
assert.ok(targets.includes(values.agent), "Choose an AgentDeck Desktop with --agent.");
assert.ok(!selfDispatch || values.agent === "codex", "Use --agent codex for the same-Desktop smoke test.");
const root = realpathSync(tmpdir()),
  directory = mkdtempSync(join(root, "agentdeck-native-setup-acceptance-")),
  data = join(directory, "data");
const environment = { ...process.env };
delete environment.AGENTDECK_NATIVE_CONFIG_HOME;
const workspace = selfDispatch ? join(directory, "workspace") : directory;
const accountHome = environment.CODEX_HOME ?? join(homedir(), ".codex");
if (selfDispatch) environment.CODEX_HOME = join(directory, "codex-profile");
const child = fork(resolve("packages/hub-daemon/dist/main.mjs"), ["--data-dir", data], {
  env: environment,
  execArgv: [],
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  windowsHide: true,
});
const exited = once(child, "exit");
child.stderr.resume();
const report = {
  agent: values.agent,
  timestamp: new Date().toISOString(),
  checks: [],
  nativeToolsLoaded: false,
  passed: false,
};
const canceled = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => canceled.abort(new Error("Native setup acceptance was interrupted.")));
const deadline = (ms) => AbortSignal.any([canceled.signal, AbortSignal.timeout(ms)]);
let runtime,
  actor,
  preview,
  originals,
  attempted = false,
  restored = false;
const read = (path) => (existsSync(path) ? readFileSync(path) : null);
const same = (one, two) => (one === null ? two === null : two !== null && one.equals(two));
const hash = (bytes) => (bytes === null ? null : createHash("sha256").update(bytes).digest("hex"));
const compare = () => [...originals].every(([path, before]) => same(before, read(path)));
async function admin(action, input, signal = AbortSignal.timeout(45000)) {
  const response = await fetch(runtime.url + "/admin/" + action, {
    method: input === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + runtime.adminToken, "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
    signal,
  });
  const result = await response.json();
  assert.ok(response.ok && result.ok !== false, result.message ?? "Native setup request failed.");
  return result;
}
function checked(name, details = {}) {
  report.checks.push({ name, ...details });
  console.log(JSON.stringify({ check: name, ...details }));
}
async function verifyLoaded(signal) {
  while (!signal.aborted) {
    const view = await admin("setup_preview", { target: values.agent, instanceId: actor.instanceId }, signal);
    if (view.verifiedAt && view.runtime?.state === "connected" && view.runtime.toolCount === 9) {
      report.hubToolsList = { verifiedAt: view.verifiedAt, toolCount: view.runtime.toolCount };
      return;
    }
    await delay(100, undefined, { signal });
  }
  signal.throwIfAborted();
}
async function waitForAntigravity(view, expected) {
  const signal = deadline(30000);
  // Updating the MCP file can overlap with the Desktop service's own reload.
  while (view.runtime?.state !== expected) {
    if (view.runtime?.state === "error") throw new Error(view.runtime.message);
    const diagnostic = view.runtime?.message ?? "Antigravity did not report MCP status.";
    try {
      await delay(300, undefined, { signal });
      view = await admin("setup_reload", { target: "antigravity" }, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      throw new Error(diagnostic, { cause: error });
    }
  }
  return view.runtime;
}
async function verifyClaude() {
  const detection = (await admin("installations")).adapters.find(
    (adapter) => adapter.agentType === "claude-code",
  );
  assert.ok(detection?.executablePath, "The native Claude Code executable was not found.");
  const path = preview.configPaths.find((path) => basename(path) === ".claude.json");
  assert.ok(path, "The installed Claude Code user configuration was not found.");
  const profile = join(directory, "claude-user");
  mkdirSync(profile);
  copyFileSync(path, join(profile, basename(path)));
  // Startup can migrate the Claude profile. Use the installed configuration
  // bytes in an isolated user scope for the no-prompt native probe.
  const env = { ...environment, CLAUDE_CONFIG_DIR: profile };
  const require = createRequire(resolve("packages/adapters/package.json"));
  const { query } = await import(pathToFileURL(require.resolve("@anthropic-ai/claude-agent-sdk")).href);
  let native;
  try {
    native = execFileSync(detection.executablePath, ["mcp", "get", "agent_hub"], {
      cwd: directory,
      env,
      windowsHide: true,
      encoding: "utf8",
      timeout: 15000,
      stdio: "pipe",
    });
  } catch {
    throw new Error("Claude Code could not find the generated user-level MCP entry.");
  }
  assert.ok(
    native.includes("agent_hub") && native.includes(preview.bindingPath),
    "Claude Code did not read the user-level MCP entry.",
  );
  checked("claude_code_native_configuration_readback", { isolatedProfile: true });
  const control = await nativeControl();
  let managed;
  const release = Promise.withResolvers(),
    abortController = new AbortController();
  const signal = deadline(35000),
    stop = () => abortController.abort(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  const execution = query({
    prompt: (async function* () {
      await release.promise;
    })(),
    options: {
      cwd: directory,
      pathToClaudeCodeExecutable: detection.executablePath,
      abortController,
      env,
      persistSession: false,
      settingSources: ["user"],
      permissionMode: "dontAsk",
      spawnClaudeCodeProcess: (options) => {
        managed = control.spawnManaged(options.command, options.args, options.cwd ?? directory, options.env);
        managed.child.stderr.resume();
        return managed.child;
      },
    },
  });
  try {
    for (;;) {
      const hub = (await execution.mcpServerStatus()).find((server) => server.name === "agent_hub");
      if (hub?.status === "connected") break;
      if (hub?.status === "failed" || hub?.status === "disabled")
        throw new Error("Claude Code's user-level Hub status was " + hub.status + ".");
      await delay(200, undefined, { signal });
    }
    await verifyLoaded(signal);
    checked("claude_code_native_mcp_loaded", { tools: 9 });
  } finally {
    signal.removeEventListener("abort", stop);
    release.resolve();
    execution.close();
    if (managed) {
      await Promise.race([managed.exited, delay(1500)]);
      if (managed.isAlive()) await managed.kill();
    }
    control.close();
  }
}
async function verifyOpenCode() {
  const control = await nativeControl();
  let server;
  try {
    const desktop = (await control.discoverDesktops()).find(({ agentType }) => agentType === "opencode");
    const executable =
      desktop?.executablePath && join(dirname(desktop.executablePath), "resources", "opencode-cli.exe");
    assert.ok(
      executable && existsSync(executable),
      "The OpenCode Desktop bundled native executable was not found.",
    );
    const password = randomUUID();
    server = control.spawnManaged(
      executable,
      ["serve", "--hostname", "127.0.0.1", "--port", "0"],
      directory,
      { ...environment, OPENCODE_PASSWORD: password },
    );
    const signal = AbortSignal.timeout(45000);
    const url = await new Promise((ready, reject) => {
      let output = "";
      signal.addEventListener(
        "abort",
        () => reject(new Error("OpenCode's private native API did not start.")),
        { once: true },
      );
      server.child.once("error", reject);
      server.child.once("exit", (code) => reject(new Error("OpenCode's native API exited with " + code)));
      const receive = (bytes) => {
        output = (output + String(bytes)).slice(-4000);
        const address = output.match(/http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d*)/);
        if (address) ready("http://127.0.0.1:" + address[1]);
      };
      server.child.stdout.on("data", receive);
      server.child.stderr.on("data", receive);
    });
    const headers = { Authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") };
    const location = "?" + new URLSearchParams({ "location[directory]": directory });
    // OpenCode 2.3 lists MCP before activating a cold location's plugins.
    // Start the location through the native plugin API, then wait for MCP.
    for (;;) {
      const boot = await fetch(url + "/api/plugin" + location, { signal, headers });
      assert.equal(boot.status, 200, "The OpenCode native plugin API rejected the test location.");
      const plugins = await boot.json();
      const response = await fetch(url + "/api/mcp" + location, { signal, headers });
      assert.equal(response.status, 200, "The OpenCode native API rejected the MCP status request.");
      const status = await response.json(),
        data = status.data ?? status;
      const entry = Array.isArray(data)
        ? data.find((server) => server.name === "agent_hub")
        : (data.agent_hub ?? data.servers?.agent_hub);
      const phase = typeof entry?.status === "string" ? entry.status : entry?.status?.status;
      report.nativeMcpStatus = {
        phase: phase ?? "missing",
        configuredServers: Object.keys(data).length,
        loadedPlugins: Array.isArray(plugins.data) ? plugins.data.length : undefined,
      };
      if (phase === "connected") break;
      if (phase === "failed")
        throw new Error("OpenCode loaded its user config but agent_hub could not connect.");
      await delay(250, undefined, { signal });
    }
    await verifyLoaded(signal);
    checked("opencode_desktop_native_mcp_loaded", { tools: 9 });
    const signalHistory = AbortSignal.timeout(15000);
    while (!signalHistory.aborted) {
      const state = await admin("state");
      if (
        state.sessions.some((session) => session.instanceId === actor.instanceId && session.externalSessionId)
      ) {
        checked("opencode_desktop_readonly_history_imported");
        return;
      }
      await delay(250, undefined, { signal: signalHistory });
    }
  } finally {
    await server?.kill();
    control.close();
  }
}
async function verifyCodexSelfDispatch(rpc) {
  const signal = deadline(110000);
  const model = (await rpc.request("model/list", { limit: 50, includeHidden: false }, signal)).data.find(
    (item) => item.isDefault,
  );
  assert.ok(model, "Codex did not advertise a default model for the smoke test.");
  const modelId = model.model ?? model.id;
  const workerEffort = model.supportedReasoningEfforts.find(
    ({ reasoningEffort }) => reasoningEffort === "low",
  )?.reasoningEffort;
  const { thread } = await rpc.request(
    "thread/start",
    {
      cwd: workspace,
      model: modelId,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
      config: { features: { multi_agent: false } },
    },
    signal,
  );
  const marker = "SELF-DISPATCH-" + randomUUID().slice(0, 8).toUpperCase();
  const tasks = Promise.withResolvers();
  const calls = [];
  let answer = "";
  const fail = (error) => tasks.resolve({ status: "failed", error: { message: error.message } });
  const respond = (request) =>
    rpc.respond(request.id, undefined, {
      code: -32601,
      message: "This smoke test needs no interactive actions.",
    });
  const readTurn = ({ method, params }) => {
    if (params?.threadId !== thread.id) return;
    const item = params.item;
    if (method === "item/completed") {
      if (item?.type === "agentMessage") answer = item.text;
      if (item?.type === "mcpToolCall" && item.server === "agent_hub") {
        calls.push({ tool: item.tool, status: item.status });
      }
    }
    if (method === "turn/completed") tasks.resolve(params.turn);
  };
  rpc.on("failure", fail);
  rpc.on("request", respond);
  rpc.on("notification", readTurn);
  try {
    const input = {
      instance_id: actor.instanceId,
      target: { strategy: "spawn_tab", tab_title: "Same Desktop smoke test" },
      prompt: "Return the exact text " + marker + ". Use no tools and make no changes.",
      model: modelId,
      effort: workerEffort,
      edit: false,
      wait_mode: "async",
      timeout_seconds: 65,
    };
    await rpc.request(
      "turn/start",
      {
        threadId: thread.id,
        model: modelId,
        effort: workerEffort,
        input: [
          {
            type: "text",
            text: [
              "This is a read-only AgentDeck smoke test. Use only the installed agent_hub MCP.",
              "Call hub_dispatch exactly once with these arguments: " + JSON.stringify(input),
              "Use hub_wait_tasks with the returned task ID to read the actual Worker answer. Wait again if it is still running.",
              "Reply with the exact marker you read from the Worker result.",
            ].join("\n"),
            text_elements: [],
          },
        ],
      },
      signal,
    );
    const turn = await Promise.race([
      tasks.promise,
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
    assert.equal(turn.status, "completed", turn.error?.message);
    report.selfDispatch = { model: modelId, calls, masterNativeSessionId: thread.id };
    assert.equal(
      calls.filter((call) => call.tool === "hub_dispatch" && call.status === "completed").length,
      1,
    );
    assert.ok(calls.some((call) => call.tool === "hub_wait_tasks" && call.status === "completed"));
    const state = await admin("state");
    const dispatched = state.tasks.filter((task) => task.caller_instance_id === actor.instanceId);
    assert.equal(dispatched.length, 1);
    const [task] = dispatched;
    const worker = state.sessions.find((session) => session.sessionId === task.target_session_id);
    assert.ok(
      worker?.externalSessionId && worker.externalSessionId !== thread.id,
      "The Worker must have a distinct native session.",
    );
    assert.equal(task.target_instance_id, actor.instanceId);
    assert.deepEqual(task.call_chain, [actor.instanceId, actor.instanceId]);
    assert.equal(task.depth, 1);
    assert.equal(task.edit_requested, false);
    assert.equal(task.status, "succeeded", task.error);
    assert.equal(task.answer?.trim(), marker);
    assert.equal(answer.trim(), marker);
    Object.assign(report.selfDispatch, {
      instanceId: actor.instanceId,
      taskId: task.task_id,
      status: task.status,
      strategy: input.target.strategy,
      readOnly: true,
      depth: task.depth,
      callChain: task.call_chain,
      answer: marker,
      workerHubSessionId: worker.sessionId,
      workerNativeSessionId: worker.externalSessionId,
    });
    checked("native_codex_master_spawned_and_read_same_desktop_worker", { status: task.status });
  } finally {
    rpc.off("failure", fail);
    rpc.off("request", respond);
    rpc.off("notification", readTurn);
  }
}
async function verifyConfiguredMaster() {
  const control = await nativeControl();
  try {
    await probes[values.agent]({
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
    });
    const name = values.agent === "dsh" ? "dsh_desktop" : values.agent.replaceAll("-", "_");
    checked(name + "_native_mcp_loaded", { tools: report.hubToolsList.toolCount });
  } catch (error) {
    report.nativeClientError = control.redactPublicText(String(error.message)).slice(0, 2100);
    throw new Error(report.nativeClientError, { cause: error });
  } finally {
    control.close();
  }
}
try {
  await new Promise((ready, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Native setup Hub did not start.")), 12000);
    child.stdout.on("data", (bytes) => {
      output += bytes;
      if (output.includes('"type":"ready"')) {
        clearTimeout(timer);
        ready();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("Hub exited during startup: " + code));
    });
  });
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  if (selfDispatch) {
    mkdirSync(workspace);
    const auth = read(join(accountHome, "auth.json"));
    if (auth !== null) {
      const control = await nativeControl();
      try {
        control.writePrivateFile(join(environment.CODEX_HOME, "auth.json"), auth.toString("utf8"));
      } finally {
        control.close();
      }
    }
    checked("isolated_codex_profile_and_workspace");
  }
  actor = await admin("open", {
    agentType: values.agent,
    cwd: workspace,
    displayName: "Native setup acceptance",
  });
  await admin("role", { instanceId: actor.instanceId, role: "master" });
  preview = await admin("setup_preview", { target: values.agent, instanceId: actor.instanceId });
  assert.equal(
    preview.installed,
    false,
    "Use the existing installation's normal controls instead of replacing it during acceptance.",
  );
  assert.equal(preview.conflict, null);
  const configurationFiles = preview.skillPath
    ? [...preview.configPaths, preview.skillPath]
    : preview.configPaths;
  originals = new Map(configurationFiles.map((path) => [path, read(path)]));
  if (preview.skillPath)
    assert.equal(originals.get(preview.skillPath), null, "Acceptance would change an existing Hub skill.");
  attempted = true;
  const installed = await admin("setup_install", { target: values.agent, instanceId: actor.instanceId });
  assert.equal(installed.installed, true);
  assert.equal(installed.instanceId, actor.instanceId);
  checked(selfDispatch ? "isolated_native_configuration_installed" : "real_global_configuration_installed");
  if (values.agent === "antigravity") {
    const native = await waitForAntigravity(installed, "connected");
    assert.equal(native.toolCount, 9, "The native Antigravity service must report all Hub tools.");
    await verifyLoaded(deadline(5000));
    checked("antigravity_native_mcp_loaded", { tools: native.toolCount });
  } else if (values.agent === "claude-code") {
    await verifyClaude();
  } else if (values.agent === "opencode") {
    await verifyOpenCode();
  } else if (Object.hasOwn(probes, values.agent)) {
    await verifyConfiguredMaster();
  } else {
    const detection = (await admin("installations")).adapters.find(
      (adapter) => adapter.agentType === "codex",
    );
    assert.ok(detection?.executablePath);
    let parsed;
    try {
      parsed = JSON.parse(
        execFileSync(detection.executablePath, ["mcp", "get", "agent_hub", "--json"], {
          env: environment,
          cwd: workspace,
          windowsHide: true,
          encoding: "utf8",
          timeout: 15000,
          stdio: "pipe",
        }),
      );
    } catch {
      throw new Error("The native Codex CLI did not accept the generated MCP configuration.");
    }
    assert.ok(JSON.stringify(parsed).includes(JSON.stringify(preview.bindingPath)));
    checked("codex_native_configuration_readback");
    const control = await nativeControl();
    let rpc;
    try {
      const require = createRequire(resolve("packages/hub-daemon/package.json"));
      const parse = require("smol-toml").parse;
      const definitions =
        parse(
          originals
            .get(preview.configPath)
            ?.toString("utf8")
            .replace(/^\uFEFF/, "") ?? "",
        ).mcp_servers ?? {};
      const others = Object.keys(definitions).filter((name) => name !== "agent_hub");
      const installedDefinitions = parse(
        readFileSync(preview.configPath, "utf8").replace(/^\uFEFF/, ""),
      ).mcp_servers;
      for (const name of others) assert.deepEqual(installedDefinitions[name], definitions[name]);
      checked("existing_codex_mcp_entries_preserved", { servers: others });
      assert.ok(
        others.every((name) => /^[A-Za-z0-9_-]+$/.test(name)),
        "The native probe needs simple MCP server names for scoped command-line overrides.",
      );
      const args = others.flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]);
      // Keep the installed agent_hub definition untouched. Scope unrelated server startup to this probe process.
      rpc = new control.JsonRpcProcess(
        detection.executablePath,
        [...args, "app-server", "--stdio"],
        workspace,
        environment,
      );
      const signal = deadline(35000);
      await rpc.request(
        "initialize",
        { clientInfo: { name: "agentdeck-native-setup-acceptance", version: "0.1.0" }, capabilities: {} },
        signal,
      );
      rpc.notify("initialized", {});
      let native;
      do {
        const status = await rpc.request("mcpServerStatus/list", { limit: 100 }, signal);
        native = status.data?.find((server) => server.name === "agent_hub");
        if (native && Object.keys(native.tools ?? {}).length === 9) break;
        await delay(200, undefined, { signal });
      } while (true);
      checked("codex_native_mcp_loaded", { tools: Object.keys(native.tools).length });
      if (selfDispatch) await verifyCodexSelfDispatch(rpc);
    } finally {
      await rpc?.close();
      control.close();
    }
  }
  report.nativeToolsLoaded = true;
  await admin("role", { instanceId: actor.instanceId, role: "off" });
  assert.equal(JSON.parse(readFileSync(preview.bindingPath, "utf8")).state, "off");
  checked("native_binding_role_revoked");
  await admin("close", { instanceId: actor.instanceId });
  assert.equal(JSON.parse(readFileSync(preview.bindingPath, "utf8")).state, "closed");
  checked("native_binding_closed");
  const removed = await admin("setup_uninstall", { target: values.agent });
  assert.equal(removed.installed, false);
  if (values.agent === "antigravity") await waitForAntigravity(removed, "removed");
  assert.ok(compare(), "Native configuration and skill must be restored byte for byte.");
  restored = true;
  checked("native_configuration_restored");
  report.passed = true;
} catch (error) {
  report.error = error.message;
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
} finally {
  if (attempted && !restored && runtime) {
    try {
      await admin("setup_uninstall", { target: values.agent });
      restored = compare();
    } catch (error) {
      report.restoreError = error.message;
    }
  }
  if (child.connected) child.send("shutdown");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 5000);
  await exited;
  clearTimeout(timer);
  if (selfDispatch)
    rmSync(join(environment.CODEX_HOME, "auth.json"), { force: true, maxRetries: 4, retryDelay: 100 });
  report.restored = !attempted || restored;
  report.files = originals
    ? [...originals].map(([path, before]) => {
        const after = read(path);
        return {
          path,
          kind: path === preview.skillPath ? "skill" : "config",
          before: hash(before),
          after: hash(after),
          agentHubPresentAfter: after?.includes("agent_hub") ?? false,
        };
      })
    : [];
  if (!report.restored) {
    report.recoveryDirectory = data;
    report.passed = false;
    process.exitCode = 1;
  }
  const output = resolve("_work", "verification");
  mkdirSync(output, { recursive: true });
  if (report.restored) {
    const target = realpathSync(directory);
    assert.equal(dirname(target), root);
    assert.ok(target.includes("agentdeck-native-setup-acceptance-"));
    rmSync(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
  if (selfDispatch) report.temporaryProfileRemoved = !existsSync(directory);
  const reportFile = join(
    output,
    selfDispatch ? "self-dispatch-codex.json" : `desktop-container-bus-${values.agent}.json`,
  );
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, restored: report.restored, reportFile }));
  // Native SDKs can retain their own idle timers after closing the managed
  // worker. At this point the reports and restoration have both finished.
  if (values.agent === "qoder-cn") process.stdout.write("", () => process.exit(process.exitCode ?? 0));
}
