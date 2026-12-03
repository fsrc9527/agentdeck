import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { launchDesktop } from "./support.js";

interface ProcessIdentity {
  pid: number;
  parent: number;
  name: string;
  created: string;
}
const execute = promisify(execFile);
async function processes(): Promise<ProcessIdentity[]> {
  const script =
    "Get-CimInstance Win32_Process | Select-Object @{n='pid';e={$_.ProcessId}},@{n='parent';e={$_.ParentProcessId}},@{n='name';e={$_.Name}},@{n='created';e={if ($_.CreationDate) {$_.CreationDate.ToUniversalTime().ToString('O')}}} | ConvertTo-Json -Compress";
  const { stdout } = await execute(
    join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
  );
  return JSON.parse(stdout.replace(/^\uFEFF/, ""));
}
function descendants(snapshot: ProcessIdentity[], parent: number) {
  const ids = new Set([parent]);
  let added = true;
  while (added) {
    added = false;
    for (const process of snapshot)
      if (ids.has(process.parent) && !ids.has(process.pid)) {
        ids.add(process.pid);
        added = true;
      }
  }
  return snapshot.filter((process) => ids.has(process.pid));
}

for (const mode of ["close", "kill"] as const)
  test(`reclaims actual Claude and Qoder SDK descendants after native host ${mode}`, async ({}, testInfo) => {
    test.skip(
      process.platform !== "win32" || process.env.AGENTDECK_NATIVE_LIFECYCLE_TEST !== "1",
      "Run pnpm test:lifecycle:live for real native SDK process ownership checks.",
    );
    test.setTimeout(160000);
    const desktop = await launchDesktop(1500, { native: true });
    let reopened: Awaited<ReturnType<typeof launchDesktop>> | undefined,
      closed = false;
    const report: Record<string, any> = { timestamp: new Date().toISOString(), mode, passed: false };
    try {
      const runtime = JSON.parse(readFileSync(join(desktop.directory, "runtime.json"), "utf8"));
      const tasks = [];
      for (const [agentType, model] of [
        ["claude-code", "claude-sonnet-5"],
        ["qoder-cn", "DeepSeek-Flash"],
      ]) {
        const agent = await desktop.admin("/admin/open", { agentType, cwd: desktop.directory });
        const task = await desktop.admin("/admin/send", {
          instance_id: agent.instanceId,
          model,
          effort: "low",
          timeout_seconds: 90,
          prompt:
            "Use no tools. Produce a detailed review with one hundred numbered sections discussing tests for a finite clamp function. This is a process-lifecycle acceptance task; the operator will stop generation shortly.",
        });
        tasks.push({ ...task, agent });
      }
      let owned: ProcessIdentity[] = [];
      await expect
        .poll(
          async () => {
            const state = await desktop.admin("/admin/state"),
              snapshot = await processes();
            owned = descendants(snapshot, runtime.pid);
            return {
              nativeNames: ["claude.exe", "qoderclicn.exe"].map((name) =>
                owned.some((process) => process.name.toLowerCase() === name),
              ),
              active: tasks.every((task) =>
                state.tasks.some(
                  (entry: any) => entry.task_id === task.task_id && entry.status === "running",
                ),
              ),
              sessions: tasks.every((task) =>
                state.sessions.some(
                  (session: any) => session.sessionId === task.target_session_id && session.externalSessionId,
                ),
              ),
            };
          },
          { timeout: 70000, intervals: [400] },
        )
        .toEqual({ nativeNames: [true, true], active: true, sessions: true });
      // Store only the process tree owned by this test Hub, never command lines or credentials.
      report.owned = owned;
      report.hostPid = desktop.hostPid;
      report.hubPid = runtime.pid;
      expect(owned.some((process) => process.pid === runtime.pid)).toBe(true);
      if (mode === "kill") await desktop.terminate();
      else {
        await desktop.close();
        closed = true;
      }
      await expect
        .poll(
          async () => {
            const current = await processes();
            return owned
              .filter((previous) =>
                current.some(
                  (process) => process.pid === previous.pid && process.created === previous.created,
                ),
              )
              .map((process) => ({ pid: process.pid, name: process.name }));
          },
          { timeout: 10000, intervals: [200] },
        )
        .toEqual([]);
      report.survivingOwnedProcesses = [];
      if (mode === "kill") {
        reopened = await launchDesktop(1500, { native: true, reuseDirectory: desktop.directory });
        expect((await reopened.admin("/admin/state")).agents).toHaveLength(0);
        for (const task of tasks) {
          const agent = await reopened.admin("/admin/open", {
            instanceId: task.agent.instanceId,
            agentType: task.agent.agentType,
            cwd: desktop.directory,
          });
          expect(agent.hubRole).toBe("off");
        }
        const state = await reopened.admin("/admin/state");
        for (const task of tasks)
          expect(state.tasks.find((entry: any) => entry.task_id === task.task_id).status).toBe(
            "disconnected",
          );
        report.interruptedTasksRecovered = tasks.length;
      }
      report.passed = true;
    } catch (error) {
      report.error = (error as Error).message;
      throw error;
    } finally {
      const output = resolve("_work/verification");
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, `native-process-${mode}.json`), JSON.stringify(report, null, 2));
      await testInfo.attach("native-process-lifecycle", {
        body: JSON.stringify(report),
        contentType: "application/json",
      });
      try {
        await reopened?.close();
      } finally {
        if (!closed) await desktop.close();
      }
    }
  });
