import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { nativeControl } from "../../../scripts/native-control.mjs";
import { launchDesktop } from "./support.js";

const digest = (path: string) =>
  existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;

test("connects a native Antigravity Master to imported Codex history, approves a real write in the center and returns the result to the board", async ({}, testInfo) => {
  test.skip(
    process.env.AGENTDECK_NATIVE_DESKTOP_TEST !== "1",
    "Run pnpm test:desktop:live to use the configured native accounts.",
  );
  test.setTimeout(260000);
  const desktop = await launchDesktop(1500, { native: true });
  const { application, page, directory, admin } = desktop;
  const project = join(directory, "project");
  mkdirSync(project);
  const report: Record<string, any> = { timestamp: new Date().toISOString(), passed: false };
  const marker = "DECK-" + randomUUID().slice(0, 8).toUpperCase();
  const control = await nativeControl();
  let rpc: InstanceType<typeof control.JsonRpcProcess> | undefined;
  let client: Awaited<ReturnType<typeof control.AntigravityClient.discover>> | undefined;
  let conversationId: string | undefined;
  let expectedFiles: Map<string, string | null> | undefined;
  let restored = true;

  try {
    await page.evaluate(() => window.agentdeck.settings({ autoLaunchDesktop: false }));
    const native = (await admin("/admin/installations")).adapters.find(
      (adapter: any) => adapter.agentType === "codex",
    );
    expect(native?.executablePath).toBeTruthy();
    const require = createRequire(resolve("packages/hub-daemon/package.json"));
    const nativeTOML = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
    const registered =
      require("smol-toml").parse(readFileSync(nativeTOML, "utf8").replace(/^\uFEFF/, "")).mcp_servers ?? {};
    const names = Object.keys(registered);
    expect(names.every((name) => /^[A-Za-z0-9_-]+$/.test(name))).toBe(true);
    const codexModel = "gpt-6.2-sol";
    const sourceSignal = AbortSignal.timeout(75000);
    rpc = new control.JsonRpcProcess(
      native.executablePath,
      [...names.flatMap((name) => ["-c", "mcp_servers." + name + ".enabled=false"]), "app-server", "--stdio"],
      project,
      process.env,
    );
    const sourceComplete = Promise.withResolvers<any>();
    void sourceComplete.promise.catch(() => {});
    rpc.on("failure", (error: Error) => sourceComplete.reject(error));
    rpc.on("notification", (event: any) => {
      if (event.method === "turn/completed") sourceComplete.resolve(event.params.turn);
    });
    await rpc.request(
      "initialize",
      { clientInfo: { name: "agentdeck-desktop-history-acceptance", version: "0.1.0" }, capabilities: {} },
      sourceSignal,
    );
    rpc.notify("initialized", {});
    const original = await rpc.request(
      "thread/start",
      { cwd: project, model: codexModel, approvalPolicy: "never", sandbox: "read-only" },
      sourceSignal,
    );
    const sourceThread = original.thread.id;
    await rpc.request(
      "turn/start",
      {
        threadId: sourceThread,
        model: codexModel,
        effort: "low",
        cwd: project,
        approvalPolicy: "never",
        input: [
          {
            type: "text",
            text:
              "Use no tools. The acceptance reference for this project is " +
              marker +
              ". Reply with the reference only.",
            text_elements: [],
          },
        ],
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      },
      sourceSignal,
    );
    const status = await Promise.race([sourceComplete.promise, delay(76000, null, { signal: sourceSignal })]);
    expect(status?.status).toBe("completed");
    await rpc.close();
    rpc = undefined;

    const worker = await admin("/admin/open", { agentType: "codex", cwd: project });
    const master = await admin("/admin/open", { agentType: "antigravity", cwd: project });
    await admin("/admin/role", { instanceId: master.instanceId, role: "master" });
    let source: any;
    await expect
      .poll(
        async () => {
          source = (await admin("/admin/state")).sessions.find(
            (session: any) =>
              session.instanceId === worker.instanceId && session.externalSessionId === sourceThread,
          );
          return Boolean(source);
        },
        { timeout: 20000 },
      )
      .toBe(true);
    expect((await admin("/admin/state")).tasks).toHaveLength(0);
    report.source = { agent: "codex", nativeSessionId: sourceThread, imported: true };

    const setup = await admin("/admin/setup_preview", {
      target: "antigravity",
      instanceId: master.instanceId,
    });
    expect(setup.installed).toBe(false);
    expect(setup.conflict).toBeNull();
    const configurationFiles = setup.skillPath ? [...setup.configPaths, setup.skillPath] : setup.configPaths;
    expectedFiles = new Map(configurationFiles.map((path) => [path, digest(path)]));
    restored = false;
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    const row = settings.locator(".bus-row").filter({ has: page.getByText("Antigravity", { exact: true }) });
    await row.getByRole("button", { name: "一键启用" }).click();
    await expect(row).toContainText("协作总线已连通", { timeout: 30000 });
    await settings.getByRole("button", { name: "关闭对话框" }).click();

    const signal = AbortSignal.timeout(140000);
    client = await control.AntigravityClient.discover(signal);
    const projectId = randomUUID();
    await client.request(
      "language-server",
      "CreateProject",
      {
        backend: "BACKEND_TYPE_LOCAL",
        project: {
          id: projectId,
          name: "AgentDeck Desktop acceptance",
          projectResources: { resources: [{ folderUri: pathToFileURL(project).href }] },
        },
      },
      signal,
    );
    const { response: catalog } = await client.request("language-server", "GetAvailableModels", {}, signal);
    const model = "gemini-4-carbon-low";
    const nativeModel = catalog.models[model]?.model;
    expect(nativeModel).toBeTruthy();
    const nativeMaster = await client.request(
      "conversations",
      "CreateConversation",
      {
        projectId,
        title: "AgentDeck · Desktop collaboration acceptance",
        tags: ["agent-hub", "acceptance"],
        model,
        prompt: [],
      },
      signal,
    );
    conversationId = nativeMaster.conversation.id;
    report.master = { agent: "antigravity", nativeSessionId: conversationId };
    const instructions = [
      "Use the agent_hub MCP tools to carry out this bounded test. Your own native file and terminal tools are unnecessary.",
      "Use hub_get_snapshot with detail_level turns to read this already-open Codex session. Retrieve its exact short acceptance reference. The reference is intentionally omitted.",
      JSON.stringify({ instance_id: worker.instanceId, session_id: source.sessionId }),
      "Call hub_dispatch exactly once. In its prompt, ask the worker to create acceptance.txt in the project, containing only the exact reference read from the source session, and then repeat the reference. The human will approve this write.",
      JSON.stringify({
        instance_id: worker.instanceId,
        model: codexModel,
        effort: "low",
        target: { strategy: "spawn_tab" },
        edit: true,
        wait_mode: "async",
        timeout_seconds: 90,
      }),
      "Use hub_wait_tasks with timeout_seconds 15 and the actual task ID until it succeeds. Use hub_post_board with channel acceptance, key desktop-container, title Desktop round trip, and include the completed result and exact acceptance reference. Then give a short answer with that reference.",
    ].join("\n\n");
    const messageId = randomUUID();
    await client.request(
      "language-server",
      "SendUserCascadeMessage",
      {
        cascadeId: conversationId,
        items: [{ text: instructions }],
        cascadeConfig: {
          plannerConfig: {
            requestedModel: { model: nativeModel },
            toolConfig: {
              permissionConfig: {
                permissionsV2: true,
                effectivePermissionPreset: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
                effectiveGrants: {
                  allow: ["mcp(*)"],
                  deny: [
                    "write_file(*)",
                    "command(*)",
                    "read_file(*)",
                    "execute_url(*)",
                    "download_url(*)",
                    "read_url(*)",
                  ],
                },
              },
            },
          },
        },
        dynamicWorkspaceUris: [pathToFileURL(project).href],
        blocking: false,
        propagateError: true,
        clientMessageId: messageId,
      },
      signal,
    );

    const center = page.getByRole("region", { name: "协作中心", exact: true });
    const approval = center.getByRole("button", { name: "批准本次", exact: true });
    await expect(approval).toBeVisible({ timeout: 65000 });
    const pending = (await admin("/admin/state")).tasks.find(
      (task: any) => task.status === "waiting_approval",
    );
    expect(pending).toMatchObject({
      caller_instance_id: master.instanceId,
      target_instance_id: worker.instanceId,
      cwd: project,
    });
    expect(pending.prompt).toContain(marker);
    expect(existsSync(join(project, "acceptance.txt"))).toBe(false);
    await page.screenshot({ path: testInfo.outputPath("native-desktop-approval.png") });
    await approval.click();
    report.approvedInDesktop = true;

    let nativeSteps: any[] = [],
      answer = "",
      consecutiveIdle = 0;
    while (consecutiveIdle < 2) {
      signal.throwIfAborted();
      const view = await client.request("conversations", "GetConversation", { conversationId }, signal);
      const trajectory = await client.request(
        "language-server",
        "GetCascadeTrajectorySteps",
        { cascadeId: conversationId },
        signal,
      );
      nativeSteps = trajectory.steps ?? [];
      answer = nativeSteps.map(control.publicStepText).filter(Boolean).join("\n");
      const failure = nativeSteps.map(control.turnFailure).find(Boolean);
      if (failure) throw new Error(failure);
      consecutiveIdle = view.state?.runState === "RUN_STATE_IDLE" && answer ? consecutiveIdle + 1 : 0;
      if (consecutiveIdle < 2) await delay(300, undefined, { signal });
    }
    const calls = nativeSteps
      .map((step, index) => control.nativeToolStep(step, messageId, index))
      .filter((step) => step?.kind === "mcp");
    for (const name of ["hub_get_snapshot", "hub_dispatch", "hub_wait_tasks", "hub_post_board"]) {
      expect(
        calls.some((call) => call!.toolName.includes(name)),
        name,
      ).toBe(true);
    }
    report.tools = [...new Set(calls.map((call) => call!.toolName))];
    expect(readFileSync(join(project, "acceptance.txt"), "utf8").trim()).toBe(marker);
    const final = await admin("/admin/state");
    const task = final.tasks.find((entry: any) => entry.task_id === pending.task_id);
    expect(task.status, task.error).toBe("succeeded");
    expect(task.answer).toContain(marker);
    const session = final.sessions.find((entry: any) => entry.sessionId === task.target_session_id);
    expect(session.externalSessionId).toBeTruthy();
    const transcript = await admin("/admin/snapshot", {
      instance_id: worker.instanceId,
      session_id: session.sessionId,
      detail_level: "turns",
    });
    expect(JSON.stringify(transcript.turns)).toContain(marker);
    expect(answer).toContain(marker);
    expect(final.board.find((entry: any) => entry.key === "desktop-container")?.content).toContain(marker);
    await center.getByRole("tab", { name: "共享黑板", exact: true }).click();
    await expect(center.getByText(marker, { exact: false })).toBeVisible();
    expect(application.windows()).toHaveLength(1);
    report.worker = { agent: "codex", nativeSessionId: session.externalSessionId, status: task.status };
    report.board = true;
    report.passed = true;
  } catch (error) {
    report.error = (error as Error).message;
    throw error;
  } finally {
    try {
      await rpc?.close();
      if (conversationId && client && !report.passed) {
        await client
          .request(
            "language-server",
            "CancelCascadeInvocation",
            { cascadeId: conversationId, killBackgroundTasks: true, notifyParent: true },
            AbortSignal.timeout(5000),
          )
          .catch(() => {});
      }
      if (expectedFiles) {
        await admin("/admin/setup_uninstall", { target: "antigravity" });
        report.files = [...expectedFiles].map(([path, before]) => ({ path, before, after: digest(path) }));
        restored = report.files.every((file: any) => file.before === file.after);
        report.passed &&= restored;
      }
    } finally {
      control.close();
      report.restored = restored;
      if (!restored) report.recoveryDirectory = directory;
      const folder = resolve("_work", "verification");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "desktop-container-cross-desktop.json"), JSON.stringify(report, null, 2));
      await testInfo.attach("native-acceptance", {
        body: JSON.stringify(report),
        contentType: "application/json",
      });
      await desktop.close({ preserveDirectory: !restored });
    }
    expect(restored).toBe(true);
  }
});
