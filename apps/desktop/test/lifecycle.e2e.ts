import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop } from "./support.js";

test("reopens at the same floating position and size after a normal close", async () => {
  const first = await launchDesktop();
  let reopened: Awaited<ReturnType<typeof launchDesktop>> | undefined;
  const measure = async (desktop: typeof first) => {
    const host = await desktop.application.browserWindow(desktop.page);
    await expect.poll(() => host.evaluate((window) => window.isVisible())).toBe(true);
    return host.evaluate((window) => window.getContentBounds());
  };
  try {
    const previous = await measure(first);
    await first.close({ preserveDirectory: true });
    reopened = await launchDesktop(1500, { reuseDirectory: first.directory });
    const current = await measure(reopened);
    for (const key of ["x", "y", "width", "height"] as const)
      expect(Math.abs(current[key] - previous[key])).toBeLessThanOrEqual(1);
  } finally {
    try {
      await reopened?.close();
    } finally {
      await first.close();
    }
  }
});

test("closing the single main window stops the Hub even while a task is running", async () => {
  const desktop = await launchDesktop(20000);
  try {
    const { application, page, admin, directory } = desktop;
    const agent = await admin("/admin/open", { agentType: "mock", cwd: directory });
    await admin("/admin/send", { instance_id: agent.instanceId, prompt: "CLOSE_WITH_ACTIVE_TASK" });
    await expect(page.getByRole("button", { name: "协作中心", exact: true })).toHaveAttribute(
      "data-active",
      "true",
    );
    expect(application.windows()).toHaveLength(1);
    const hubPid = JSON.parse(readFileSync(join(directory, "runtime.json"), "utf8")).pid;
    const processHandle = application.process(),
      exited = once(processHandle, "exit"),
      host = await application.browserWindow(page);
    await host.evaluate((window) => window.close()).catch(() => {});
    await exited;
    expect(processHandle.exitCode).toBe(0);
    await expect
      .poll(
        () => {
          try {
            process.kill(hubPid, 0);
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 5000 },
      )
      .toBe(false);
  } finally {
    await desktop.close();
  }
});

test("terminating Electron stops its Hub and recovers unfinished tasks on the next launch", async () => {
  const first = await launchDesktop(20000);
  let reopened: Awaited<ReturnType<typeof launchDesktop>> | undefined;
  try {
    const agent = await first.admin("/admin/open", { agentType: "mock", cwd: first.directory });
    await first.admin("/admin/role", { instanceId: agent.instanceId, role: "master" });
    const task = await first.admin("/admin/send", {
      instance_id: agent.instanceId,
      prompt: "RECOVER_AFTER_HOST_TERMINATION",
    });
    await expect.poll(async () => (await first.admin("/admin/state")).tasks[0]?.status).toBe("running");
    const hubPid = JSON.parse(readFileSync(join(first.directory, "runtime.json"), "utf8")).pid;
    await first.terminate();
    await expect
      .poll(
        () => {
          try {
            process.kill(hubPid, 0);
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 7000 },
      )
      .toBe(false);
    reopened = await launchDesktop(20000, { reuseDirectory: first.directory });
    const initial = await reopened.admin("/admin/state");
    expect(initial.agents).toHaveLength(0);
    const restored = await reopened.admin("/admin/open", {
      instanceId: agent.instanceId,
      agentType: "mock",
      cwd: first.directory,
    });
    expect(restored.hubRole).toBe("off");
    const state = await reopened.admin("/admin/state");
    expect(state.tasks.find((entry: any) => entry.task_id === task.task_id).status).toBe("disconnected");
    expect(state.sessions.some((session: any) => session.sessionId === task.target_session_id)).toBe(true);
  } finally {
    try {
      await reopened?.close();
    } finally {
      await first.close();
    }
  }
});
