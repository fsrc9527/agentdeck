import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { nativeControl } from "./native-control.mjs";

assert.equal(process.platform, "win32", "The package verifier requires Windows.");
const { values } = parseArgs({
  options: {
    portable: { type: "boolean" },
    "runtime-only": { type: "boolean" },
    "seven-zip": { type: "string" },
  },
});
const runtimeOnly = values["runtime-only"] === true;
const portable = values.portable === true;
assert.ok(!(runtimeOnly && portable), "Choose either --portable or --runtime-only.");
const execute = promisify(execFile);
const { version } = JSON.parse(readFileSync("apps/desktop/package.json", "utf8"));
const artifact = portable
  ? resolve("release", "portable", `AgentDeck-Portable-${version}-win-x64.zip`)
  : resolve("release", `AgentDeck Setup ${version}.exe`);
assert.ok(
  existsSync(artifact),
  portable ? "Run pnpm package:portable first." : "Run pnpm package:win first.",
);
const work = resolve("_work");
mkdirSync(work, { recursive: true });
const evidence = join(work, "verification");
mkdirSync(evidence, { recursive: true });
const directory = mkdtempSync(join(work, "package-acceptance-")),
  installation = join(directory, "app"),
  data = join(portable ? installation : directory, "data");
const exe = join(installation, "AgentDeck.exe"),
  probePath = join(installation, "resources/app/package-acceptance-probe.mjs");
const report = {
  timestamp: new Date().toISOString(),
  artifact,
  mode: portable ? "portable-zip" : runtimeOnly ? "extracted-runtime" : "nsis",
  checks: [],
  passed: false,
};
let application,
  exited,
  runtime,
  client,
  control,
  firstPanelSize,
  installed = false,
  uninstalled = false;
function checked(name, details = {}) {
  report.checks.push({ name, ...details });
  console.log(JSON.stringify({ check: name, ...details }));
}
async function poll(predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await predicate();
    if (value) return value;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error("The packaged application did not reach the expected state before the deadline.");
}
async function existingInstallation() {
  const reg = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  for (const hive of ["HKCU", "HKLM"]) {
    try {
      const result = await execute(
        reg,
        [
          "query",
          hive + "\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
          "/v",
          "DisplayName",
          "/s",
          "/f",
          "AgentDeck",
          "/d",
        ],
        { windowsHide: true, timeout: 10000 },
      );
      if (/^\s*DisplayName\s+REG_\w+\s+AgentDeck(?:\s.*)?$/im.test(result.stdout)) return true;
    } catch (error) {
      if (error.code !== 1) throw error;
    }
  }
  return false;
}
async function shortcuts() {
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $shell = New-Object -ComObject WScript.Shell
    $result = @{}
    foreach ($place in @('DesktopDirectory', 'Programs')) {
      $path = Join-Path ([Environment]::GetFolderPath($place)) 'AgentDeck.lnk'
      $exists = Test-Path -LiteralPath $path -PathType Leaf
      $target = if ($exists) { $shell.CreateShortcut($path).TargetPath }
      $result[$place] = @{ path = $path; exists = $exists; target = $target }
    }
    $result | ConvertTo-Json -Compress -Depth 3
  `;
  const { stdout } = await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 10000,
  });
  return JSON.parse(stdout);
}
async function admin(action, input) {
  const response = await fetch(runtime.url + "/admin/" + action, {
    method: input === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + runtime.adminToken, "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json();
  assert.ok(response.ok && result.ok !== false, result.message);
  return result;
}
async function stop() {
  if (!application || application.exitCode !== null || application.signalCode !== null) return;
  const windows = new control.DesktopWindows();
  const own = await poll(() =>
    windows
      .list()
      .find(
        (window) => window.executable.toLowerCase() === exe.toLowerCase() && window.title === "AgentDeck",
      ),
  );
  checked("installed_main_window_loaded");
  const closing = await execute(exe, [probePath, "--close", BigInt(own.handle).toString(16)], {
    cwd: installation,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    timeout: 10000,
  });
  assert.equal(JSON.parse(closing.stdout.trim()).closeRequested, true);
  await Promise.race([
    exited,
    delay(7000).then(() => {
      throw new Error("The packaged application did not close gracefully.");
    }),
  ]);
}
async function launchInstalled(environment) {
  application = spawn(exe, ["--remote-debugging-port=0"], {
    cwd: installation,
    env: environment,
    windowsHide: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  exited = once(application, "exit");
  void exited.catch(() => {});
  let startupError;
  application.once("error", (error) => {
    startupError = error;
  });
  application.stdout.resume();
  application.stderr.resume();
  await poll(async () => {
    if (startupError) throw startupError;
    if (application.exitCode !== null) throw new Error("The packaged application exited during startup.");
    try {
      runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
      return (await fetch(runtime.url + "/health", { signal: AbortSignal.timeout(1000) })).ok;
    } catch {
      return false;
    }
  });
  await verifyInstalledMonitor();
}

async function renderer(expression) {
  const port = Number(readFileSync(join(data, "profile", "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const targets = await (
    await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
  ).json();
  const pages = targets.filter((target) => target.type === "page");
  assert.equal(pages.length, 1, "The installed app must have exactly one renderer window.");
  assert.ok(
    pages[0].url.startsWith(pathToFileURL(join(installation, "resources/app/dist/renderer/index.html")).href),
    "Inspect only this acceptance installation's renderer.",
  );
  return new Promise((done, reject) => {
    const socket = new WebSocket(pages[0].webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("The installed renderer did not answer."));
    }, 4000);
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, returnByValue: true, awaitPromise: true },
        }),
      ),
    );
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      if (message.error || message.result?.exceptionDetails)
        reject(new Error("The installed monitor expression failed."));
      else done(message.result?.result?.value);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("The installed renderer connection failed."));
    });
  });
}

async function verifyPackagedIcon() {
  const size = 64;
  const ico = readFileSync(resolve("apps/desktop/build/icon.ico"));
  const entries = Array.from({ length: ico.readUInt16LE(4) }, (_, index) => 6 + 16 * index);
  const entry = entries.find((offset) => ico[offset] === size && ico[offset + 1] === size);
  assert.notEqual(entry, undefined, "The source ICO must contain a dedicated 64 px frame.");
  const length = ico.readUInt32LE(entry + 8),
    offset = ico.readUInt32LE(entry + 12);
  const single = Buffer.alloc(22);
  ico.copy(single, 0, 0, 6);
  single.writeUInt16LE(1, 4);
  ico.copy(single, 6, entry, entry + 16);
  single.writeUInt32LE(single.length, 18);
  const reference = join(directory, "source-frame-64.ico");
  writeFileSync(reference, Buffer.concat([single, ico.subarray(offset, offset + length)]));
  const expected = control.readExecutableIcon(reference, size);
  assert.ok(expected, "Windows could not render the source ICO's 64 px frame.");
  const actual = control.readExecutableIcon(exe, size);
  assert.ok(actual, "Windows did not extract an icon from the installed AgentDeck.exe.");
  assert.ok(actual.equals(expected), "AgentDeck.exe icon pixels differ from the source ICO's 64 px frame.");
  const png = await renderer(`(() => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(actual.toString("base64"))}), byte => byte.charCodeAt(0));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = ${size};
    const context = canvas.getContext("2d");
    const pixels = context.createImageData(canvas.width, canvas.height);
    for (let i = 0; i < bytes.length; i += 4) {
      const alpha = bytes[i + 3];
      if (!alpha) continue;
      pixels.data[i] = Math.round(bytes[i + 2] * 255 / alpha);
      pixels.data[i + 1] = Math.round(bytes[i + 1] * 255 / alpha);
      pixels.data[i + 2] = Math.round(bytes[i] * 255 / alpha);
      pixels.data[i + 3] = alpha;
    }
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL("image/png").split(",")[1];
  })()`);
  const screenshot = join(evidence, "app-icon-extracted.png");
  writeFileSync(screenshot, Buffer.from(png, "base64"));
  checked("installed_executable_icon_matches_source_64_px", {
    size,
    screenshot,
    sha256: createHash("sha256").update(actual).digest("hex"),
  });
}
const monitorState = `(() => {
  const capsule = document.querySelector('.center-capsule'), roster = document.querySelector('.team'), panel = document.querySelector('.collaboration-center');
  if (!capsule || !roster) return null;
  const p = panel?.getBoundingClientRect();
  return { active: capsule.dataset.active, expanded: capsule.getAttribute('aria-expanded'), centerCount: document.querySelectorAll('.collaboration-center').length,
    width: innerWidth, height: innerHeight, hasWindowBinding: 'nativeWindows' in window.agentdeck,
    ...(p ? { panelWidth: p.width, top: p.top, drag: getComputedStyle(panel).getPropertyValue('-webkit-app-region'),
      tabs: panel.querySelectorAll('[role="tab"]').length } : {}) };
})()`;
async function verifyInstalledMonitor(active = false) {
  let diagnostic;
  const state = await poll(async () => {
    try {
      const state = await renderer(monitorState);
      return state && (!active || state.active === "true") ? state : false;
    } catch (error) {
      diagnostic = error.message;
      return false;
    }
  }).catch((error) => {
    throw new Error(diagnostic ?? error.message);
  });
  assert.equal(state.expanded, "false");
  assert.equal(state.centerCount, 0);
  assert.ok(state.width >= 350 && state.width <= 460 && state.height < 650, JSON.stringify(state));
  const size = [state.width, state.height];
  firstPanelSize ??= size;
  assert.ok(
    size.every((length, index) => Math.abs(length - firstPanelSize[index]) <= 1),
    `Floating window size changed after restart: ${firstPanelSize} -> ${size}`,
  );
  assert.equal(state.hasWindowBinding, false);
  await renderer(`document.querySelector('.center-capsule').click()`);
  const panel = await poll(async () => {
    const state = await renderer(monitorState);
    return state?.expanded === "true" ? state : false;
  });
  assert.equal(panel.centerCount, 1);
  assert.equal(panel.tabs, 4);
  assert.equal(panel.drag, "no-drag");
  assert.ok(Math.abs(panel.width - panel.panelWidth) < 4);
  assert.ok(panel.top >= 44 && panel.top <= 51);
  await renderer(`document.querySelector('.center-heading button').click()`);
  await poll(async () => (await renderer(monitorState))?.expanded === "false");
  checked(
    active ? "installed_active_center_stays_in_single_window" : "packaged_floating_panel_and_activity",
    panel,
  );
}
async function verifyPackagedCapsule() {
  const full = await renderer(monitorState);
  await renderer(`document.querySelector('[aria-label="收起浮窗"]').click()`);
  const compact = await poll(async () =>
    renderer(`(() => {
      const strip = document.querySelector('.compact-shell');
      if (!strip || innerHeight > 60) return null;
      return { width: innerWidth, height: innerHeight, status: strip.querySelector('[role="status"]').textContent.trim() };
    })()`),
  );
  assert.ok(compact.width >= 251 && compact.width <= 257 && compact.height >= 51 && compact.height <= 57);
  assert.equal(compact.status, "待命");
  await renderer(`document.querySelector('[aria-label="展开浮窗"]').click()`);
  const restored = await poll(async () => {
    const state = await renderer(monitorState);
    return state?.height >= 380 ? state : false;
  });
  assert.ok(Math.abs(full.width - restored.width) <= 2 && Math.abs(full.height - restored.height) <= 2);
  checked("packaged_capsule_resizes_native_window_and_restores_panel", compact);
}
async function uninstall() {
  const file = readdirSync(installation).filter((name) => /^Uninstall.*\.exe$/i.test(name));
  assert.equal(file.length, 1);
  await execute(join(installation, file[0]), ["/S", "_?=" + installation], {
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: 120000,
  });
  assert.equal(
    await existingInstallation(),
    false,
    "The acceptance installation's registry entry must be removed.",
  );
  const links = await shortcuts();
  assert.ok(
    Object.values(links).every((link) => !link.exists),
    "The uninstaller must remove both AgentDeck shortcuts.",
  );
  checked("nsis_uninstall_removed_desktop_and_start_menu_shortcuts");
  uninstalled = true;
}
try {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(artifact)) hash.update(bytes);
  report.sha256 = hash.digest("hex");
  const registrationBefore = portable ? await existingInstallation() : undefined;
  const shortcutsBefore = portable ? await shortcuts() : undefined;
  if (portable) {
    mkdirSync(installation);
    const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    await execute(tar, ["-xf", artifact, "-C", installation], { windowsHide: true, timeout: 120000 });
    assert.ok(existsSync(exe), "The ZIP root must contain AgentDeck.exe.");
    assert.ok(existsSync(join(installation, "portable.flag")), "Portable data marker is missing.");
    assert.equal(existsSync(data), false, "The distributed ZIP must start without user data.");
    checked("portable_zip_extracts_without_an_installer_or_user_data");
  } else if (runtimeOnly) {
    const sevenZip = values["seven-zip"] ?? "7z.exe";
    const payload = join("$PLUGINSDIR", "app-64.7z");
    await execute(sevenZip, ["x", artifact, payload, "-o" + directory, "-y"], {
      windowsHide: true,
      timeout: 120000,
    });
    await execute(sevenZip, ["x", join(directory, payload), "-o" + installation, "-y"], {
      windowsHide: true,
      timeout: 120000,
    });
    assert.ok(existsSync(exe), "The installer payload must contain AgentDeck.exe.");
    checked("nsis_payload_extracted_without_installation");
  } else {
    assert.equal(
      await existingInstallation(),
      false,
      "Keep an existing AgentDeck installation intact; run installation acceptance on a clean profile.",
    );
    const initialLinks = await shortcuts();
    assert.ok(
      Object.values(initialLinks).every((link) => !link.exists),
      "Keep pre-existing AgentDeck shortcuts intact; use a clean profile.",
    );
    await execute(artifact, ["/S", "/D=" + installation], {
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 120000,
    });
    installed = existsSync(exe);
    assert.ok(installed);
    checked("nsis_installed_to_requested_directory", { directory: installation });
    const links = await shortcuts();
    for (const link of Object.values(links)) {
      assert.ok(link.exists, "Missing AgentDeck shortcut at " + link.path);
      assert.equal(link.target.toLowerCase(), exe.toLowerCase());
    }
    checked("nsis_created_desktop_and_start_menu_shortcuts", { links });
  }
  writeFileSync(
    probePath,
    [
      'import koffi from "koffi";',
      'if (process.argv.includes("--close")) { const post = koffi.load("user32.dll").func("int __stdcall PostMessageW(uintptr_t window, uint32_t message, uintptr_t wParam, intptr_t lParam)"); const closeRequested = Boolean(post(BigInt("0x" + process.argv.at(-1)), 16, 0n, 0n)); console.log(JSON.stringify({closeRequested})); if (!closeRequested) process.exitCode = 1; }',
      'else { const claude = await import("@anthropic-ai/claude-agent-sdk"), qoder = await import("@qodercn-ai/qodercn-agent-sdk"); const pid = koffi.load("kernel32.dll").func("uint32_t __stdcall GetCurrentProcessId()"); console.log(JSON.stringify({claude: typeof claude.query === "function", qoder: typeof qoder.query === "function", native: pid() === process.pid})); }',
    ].join("\n"),
  );
  const modules = await execute(exe, [probePath], {
    cwd: installation,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 100000,
  });
  assert.deepEqual(JSON.parse(modules.stdout.trim()), { claude: true, qoder: true, native: true });
  checked("packaged_sdks_native_binding_and_node_mode");
  const env = { ...process.env, AGENTDECK_DATA_DIR: data, AGENTDECK_MOCK: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  if (portable) delete env.AGENTDECK_DATA_DIR;
  await launchInstalled(env);
  if (portable) {
    assert.ok(existsSync(join(data, "runtime.json")));
    checked("portable_uses_data_next_to_executable");
  }
  await verifyPackagedCapsule();
  report.appPid = application.pid;
  report.hubPid = runtime.pid;
  checked("installed_desktop_and_hub_started");
  control = await nativeControl();
  await verifyPackagedIcon();
  const master = await admin("open", { agentType: "mock", cwd: directory, role: "master" }),
    worker = await admin("open", { agentType: "mock", cwd: directory, role: "worker" });
  const credentials = await admin("credentials", { instanceId: master.instanceId });
  const binding = join(data, "acceptance-binding.json");
  control.writePrivateFile(
    binding,
    JSON.stringify({
      schema: 1,
      state: "connected",
      instanceId: master.instanceId,
      runtimeFile: join(data, "runtime.json"),
      token: credentials.token,
    }),
  );
  const require = createRequire(resolve("packages/hub-daemon/package.json"));
  const { Client } = await import(
    pathToFileURL(require.resolve("@modelcontextprotocol/sdk/client/index.js")).href
  );
  const { StdioClientTransport } = await import(
    pathToFileURL(require.resolve("@modelcontextprotocol/sdk/client/stdio.js")).href
  );
  client = new Client({ name: "installed-package-acceptance", version: "0.1.0" });
  await client.connect(
    new StdioClientTransport({
      command: exe,
      args: [join(installation, "resources/app/dist/runtime/agent-hub-mcp.mjs")],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        AGENTDECK_BINDING_FILE: binding,
      },
      stderr: "pipe",
    }),
  );
  assert.equal((await client.listTools()).tools.length, 9);
  const prompt = "PACKAGE_INTEGRATION\n\uFEFF" + "中文🙂\0".repeat(600);
  const dispatched = await client.callTool({
    name: "hub_dispatch",
    arguments: { instance_id: worker.instanceId, prompt, wait_mode: "async" },
  });
  assert.ok(!dispatched.isError);
  const task = dispatched.structuredContent;
  const waited = await client.callTool({
    name: "hub_wait_tasks",
    arguments: { task_ids: [task.task_id], timeout_seconds: 10 },
  });
  assert.ok(!waited.isError);
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded");
  assert.ok(waited.structuredContent.tasks[0].answer.includes("PACKAGE_INTEGRATION"));
  checked("installed_mcp_shim_real_process_and_hub_roundtrip");
  const pageInput = {
    instance_id: worker.instanceId,
    session_id: task.target_session_id,
    detail_level: "turns",
    max_chars: 1000,
  };
  const initialPage = await client.callTool({ name: "hub_get_snapshot", arguments: pageInput });
  assert.ok(!initialPage.isError);
  const turnId = initialPage.structuredContent.turns.find((turn) => turn.role === "assistant").turnId;
  let text = "",
    offset = 0;
  do {
    const result = await client.callTool({
      name: "hub_get_snapshot",
      arguments: { ...pageInput, turn_id: turnId, text_offset: offset },
    });
    assert.ok(!result.isError);
    const turn = result.structuredContent.turns[0];
    text += turn.text;
    assert.ok(turn.next_text_offset === null || turn.next_text_offset > offset);
    offset = turn.next_text_offset;
  } while (offset !== null);
  assert.equal(text, waited.structuredContent.tasks[0].answer);
  checked("installed_unicode_snapshot_pages_reconstruct_complete_answer");
  const project = join(directory, "git-project"),
    hooks = join(directory, "git-hooks");
  mkdirSync(project);
  mkdirSync(hooks);
  const git = (...args) =>
    execute("git", ["-c", "core.hooksPath=" + hooks, "-c", "commit.gpgSign=false", ...args], {
      cwd: project,
      windowsHide: true,
      timeout: 15000,
    });
  await git("init", "-b", "main");
  await git("config", "user.name", "Package fixture");
  await git("config", "user.email", "fixture@localhost");
  await git("config", "core.autocrlf", "false");
  writeFileSync(join(project, "note.txt"), "package fixture\n");
  await git("add", ".");
  await git("commit", "-m", "fixture");
  const indexBefore = readFileSync(join(project, ".git", "index")),
    headBefore = (await git("rev-parse", "HEAD")).stdout;
  const isolated = await client.callTool({
    name: "hub_dispatch",
    arguments: {
      instance_id: worker.instanceId,
      cwd: project,
      prompt: "PACKAGE_ISOLATED_TASK",
      isolation: "git_worktree",
      edit: true,
    },
  });
  assert.ok(!isolated.isError);
  const isolatedTask = isolated.structuredContent;
  assert.equal(isolatedTask.status, "waiting_approval");
  await admin("approve", { taskId: isolatedTask.task_id, decision: "once" });
  const isolatedWait = await client.callTool({
    name: "hub_wait_tasks",
    arguments: { task_ids: [isolatedTask.task_id], timeout_seconds: 15 },
  });
  assert.ok(!isolatedWait.isError);
  assert.equal(
    isolatedWait.structuredContent.tasks[0].status,
    "succeeded",
    isolatedWait.structuredContent.tasks[0].error,
  );
  const isolatedRecord = (await admin("state")).worktrees.find(
    (record) => record.id === isolatedTask.worktree_id,
  );
  assert.ok(isolatedRecord);
  assert.equal(isolatedWait.structuredContent.tasks[0].cwd, isolatedRecord.cwd);
  writeFileSync(join(isolatedRecord.path, "packaged-change.txt"), "reviewed package change\n");
  assert.equal(existsSync(join(project, "packaged-change.txt")), false);
  const review = await admin("worktree_preview", { worktreeId: isolatedRecord.id });
  assert.equal(review.status, "ready");
  await admin("worktree_merge", { reviewId: review.id, revision: review.revision });
  assert.equal(readFileSync(join(project, "packaged-change.txt"), "utf8"), "reviewed package change\n");
  assert.deepEqual(readFileSync(join(project, ".git", "index")), indexBefore);
  assert.equal((await git("rev-parse", "HEAD")).stdout, headBefore);
  await admin("worktree_remove", { worktreeId: isolatedRecord.id });
  assert.equal(existsSync(isolatedRecord.path), false);
  checked("installed_isolated_git_task_and_review_merge");
  await client.close();
  client = undefined;
  await stop();
  await poll(() => {
    try {
      process.kill(runtime.pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 7000);
  checked("installed_application_and_hub_closed");
  await launchInstalled({ ...env, AGENTDECK_MOCK_DELAY_MS: "20000" });
  const restoredWorker = await admin("open", {
    instanceId: worker.instanceId,
    agentType: "mock",
    cwd: directory,
  });
  assert.equal(restoredWorker.hubRole, "off");
  const interruptedTask = await admin("send", {
    instance_id: worker.instanceId,
    prompt: "PACKAGE_FORCE_TERMINATION",
  });
  assert.equal(interruptedTask.status, "running");
  await verifyInstalledMonitor(true);
  const nativeWindows = new control.DesktopWindows(),
    crashWindow = await poll(() =>
      nativeWindows
        .list()
        .find(
          (window) => window.executable.toLowerCase() === exe.toLowerCase() && window.title === "AgentDeck",
        ),
    );
  report.crashAppPid = crashWindow.processId;
  report.crashHubPid = runtime.pid;
  process.kill(crashWindow.processId, "SIGKILL");
  if (
    application.pid !== crashWindow.processId &&
    application.exitCode === null &&
    application.signalCode === null
  )
    application.kill("SIGKILL");
  await exited;
  await poll(() => {
    try {
      process.kill(report.crashHubPid, 0);
      return false;
    } catch {
      return true;
    }
  }, 7000);
  checked("installed_force_termination_stopped_hub");
  await launchInstalled(env);
  report.recoveredAppPid = application.pid;
  report.recoveredHubPid = runtime.pid;
  assert.equal((await admin("state")).agents.length, 0);
  await admin("open", { instanceId: worker.instanceId, agentType: "mock", cwd: directory });
  assert.equal(
    (await admin("state")).tasks.find((task) => task.task_id === interruptedTask.task_id).status,
    "disconnected",
  );
  checked("installed_restart_recovered_interrupted_task");
  await stop();
  await poll(() => {
    try {
      process.kill(runtime.pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 7000);
  if (installed) {
    await uninstall();
    checked("nsis_uninstall_removed_registration");
  }
  if (portable) {
    assert.equal(await existingInstallation(), registrationBefore);
    assert.deepEqual(await shortcuts(), shortcutsBefore);
    checked("portable_preserves_registration_and_shortcuts");
  }
  report.passed = true;
} catch (error) {
  report.error = error.message;
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
  if (application?.exitCode === null && application.signalCode === null) {
    try {
      control ??= await nativeControl();
      await stop();
    } catch (error) {
      report.shutdownError = error.message;
      application.kill();
      await exited;
    }
  }
  if (installed && !uninstalled) {
    try {
      await uninstall();
    } catch (error) {
      report.uninstallError = error.message;
    }
  }
  control?.close();
  report.uninstalled = installed ? uninstalled : null;
  const reportFile = portable
    ? "packaged-windows-portable.json"
    : runtimeOnly
      ? "packaged-windows-runtime.json"
      : "packaged-windows.json";
  writeFileSync(join(evidence, reportFile), JSON.stringify(report, null, 2));
  if (!installed || uninstalled) {
    const target = realpathSync(directory);
    assert.equal(dirname(target), realpathSync(work));
    assert.ok(target.includes("package-acceptance-"));
    rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  } else {
    console.error(JSON.stringify({ recoveryDirectory: directory }));
    process.exitCode = 1;
  }
  console.log(JSON.stringify({ mode: report.mode, passed: report.passed, uninstalled: report.uninstalled }));
}
