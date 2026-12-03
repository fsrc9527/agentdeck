import { join } from "node:path";
import {
  HubError,
  nativeSetupTargets,
  type NativeSetupRuntime,
  type NativeSetupTarget,
  type NativeSetupView,
} from "@agentdeck/protocol";
import type { HubMcpConnectionInfo } from "@agentdeck/adapters";
import type { ActiveRegistry } from "../registry/active.js";
import { NativeMcpConfiguration, nativeSetupPaths } from "./configuration.js";

export interface NativeSetupOptions {
  directory: string;
  home?: string;
}
const desktopNames: Record<NativeSetupTarget, string> = {
  codex: "Codex",
  antigravity: "Antigravity",
  "claude-code": "Claude",
  opencode: "OpenCode",
  "qoder-cn": "Qoder CN",
  workbuddy: "WorkBuddy",
  zcode: "ZCode",
  dsh: "DeepSeek Harness",
};
export class NativeSetupService {
  private readonly configurations = new Map<NativeSetupTarget, NativeMcpConfiguration>();
  private readonly fingerprints = new Map<NativeSetupTarget, string>();
  private readonly issues = new Map<NativeSetupTarget, string>();
  private readonly runtime = new Map<NativeSetupTarget, NativeSetupRuntime>();
  private readonly busy = new Set<NativeSetupTarget>();
  private readonly clients = new Map<string, string>();
  private readonly verified = new Map<NativeSetupTarget, { instanceId: string; at: string }>();
  private disposed = false;
  constructor(
    private readonly registry: ActiveRegistry,
    private readonly connection: Omit<HubMcpConnectionInfo, "token" | "instanceId">,
    options: NativeSetupOptions,
    private readonly changed: () => void = () => {},
  ) {
    for (const target of nativeSetupTargets)
      this.configurations.set(
        target,
        new NativeMcpConfiguration(
          target,
          join(options.directory, "native-setup"),
          nativeSetupPaths(target, options.home),
        ),
      );
    this.synchronize();
  }
  preview(target: NativeSetupTarget, instanceId?: string): NativeSetupView {
    this.synchronize();
    const config = this.configurations.get(target)!;
    const preview = config.preview();
    const selected = instanceId ? this.registry.requireOpen(instanceId) : undefined;
    if (selected && selected.agent_type !== target)
      throw new HubError(
        "SETUP_INSTANCE_MISMATCH",
        "Choose an opened instance of the same native application.",
      );
    const bound = preview.instanceId ? this.registry.store.instance(preview.instanceId) : undefined;
    const conflict = preview.conflict ?? this.issues.get(target) ?? null;
    return {
      ...preview,
      conflict,
      selectedInstanceId: selected?.instance_id ?? null,
      connectionStatus: conflict
        ? "conflict"
        : !preview.installed
          ? "uninstalled"
          : !bound?.is_open
            ? "closed"
            : bound.hub_role === "off"
              ? "off"
              : "connected",
      canInstall: Boolean(selected && selected.hub_role !== "off" && !conflict),
      runtime: this.runtime.get(target),
      verifiedAt:
        this.verified.get(target)?.instanceId === preview.instanceId
          ? this.verified.get(target)!.at
          : undefined,
    };
  }
  async install(target: NativeSetupTarget, instanceId: string) {
    const previousId = this.configurations.get(target)!.boundInstanceId();
    const previous = previousId && this.registry.store.instance(previousId);
    if (previous && previousId !== instanceId && previous.is_open && previous.hub_role !== "off") {
      throw new HubError("SETUP_INSTANCE_BUSY", "请先关闭原绑定实例的协作角色，再切换总线绑定。");
    }
    if (this.disposed) throw new HubError("HUB_SHUTTING_DOWN", "AgentDeck is shutting down.");
    const instance = this.registry.requireOpen(instanceId);
    if (instance.agent_type !== target)
      throw new HubError(
        "SETUP_INSTANCE_MISMATCH",
        "Choose an opened instance of the same native application.",
      );
    if (instance.hub_role === "off")
      throw new HubError(
        "SETUP_ROLE_REQUIRED",
        "Enable Read-Only or Master collaboration before connecting this instance.",
      );
    return this.exclusive(target, async () => {
      this.configurations.get(target)!.install(this.info(instanceId));
      if (previousId !== instanceId) {
        this.verified.delete(target);
        this.runtime.delete(target);
      }
      this.fingerprints.delete(target);
      this.issues.delete(target);
      this.synchronize();
      await this.refresh(target, false);
      return this.preview(target, instanceId);
    });
  }
  async uninstall(target: NativeSetupTarget) {
    return this.exclusive(target, async () => {
      this.configurations.get(target)!.uninstall();
      this.fingerprints.delete(target);
      this.issues.delete(target);
      this.verified.delete(target);
      await this.refresh(target, true);
      return this.preview(target);
    });
  }
  async reload(target: NativeSetupTarget) {
    return this.exclusive(target, async () => {
      await this.refresh(target, !this.configurations.get(target)!.boundInstanceId());
      return this.preview(target);
    });
  }
  private async exclusive<T>(target: NativeSetupTarget, run: () => Promise<T>) {
    if (this.busy.has(target))
      throw new HubError("SETUP_BUSY", "A native setup operation is already running for this application.");
    this.busy.add(target);
    try {
      return await run();
    } finally {
      this.busy.delete(target);
    }
  }
  private info(instanceId: string): HubMcpConnectionInfo {
    return { ...this.connection, instanceId, token: this.registry.credentials(instanceId) };
  }
  synchronize() {
    if (this.disposed) return;
    for (const [target, config] of this.configurations) {
      try {
        const id = config.boundInstanceId();
        if (!id) {
          this.fingerprints.delete(target);
          continue;
        }
        const instance = this.registry.store.instance(id),
          state = !instance?.is_open ? "closed" : instance.hub_role === "off" ? "off" : "connected";
        const info = state === "connected" ? this.info(id) : undefined;
        const fingerprint = `${id}:${state}:${instance?.hub_role}:${info?.token ?? ""}`;
        if (this.fingerprints.get(target) === fingerprint && !this.issues.has(target)) continue;
        if (info) config.bind(info);
        else {
          config.suspend(state as "closed" | "off");
          this.verified.delete(target);
        }
        this.fingerprints.set(target, fingerprint);
        this.issues.delete(target);
      } catch (error) {
        this.issues.set(target, (error as Error).message);
      }
    }
  }
  private async refresh(target: NativeSetupTarget, removed: boolean) {
    const id = this.configurations.get(target)!.boundInstanceId();
    const proof = this.verified.get(target);
    if (!removed && id && proof?.instanceId === id && [...this.clients.values()].includes(id)) {
      this.markConnected(target);
      return;
    }
    let adapter;
    try {
      adapter = this.registry.adapters.get(target);
    } catch {}
    if (!adapter?.refreshHubMcp) {
      this.runtime.set(target, {
        state: removed ? "removed" : "reload_required",
        message: removed ? "配置已恢复。" : "已登记。请在 Desktop 重载 MCP 或新开会话。",
        checkedAt: new Date().toISOString(),
      });
      return;
    }
    try {
      this.runtime.set(target, await adapter.refreshHubMcp(removed));
    } catch (error) {
      this.runtime.set(target, {
        state: "reload_required",
        message: (error as Error).message,
        checkedAt: new Date().toISOString(),
      });
    }
  }
  private markConnected(target: NativeSetupTarget) {
    const message = `${desktopNames[target]} 已加载 9 个协作工具。`;
    this.runtime.set(target, {
      state: "connected",
      message,
      checkedAt: new Date().toISOString(),
      toolCount: 9,
    });
  }
  clientConnected(clientId: string, instanceId: string) {
    if (this.disposed) return;
    this.clients.set(clientId, instanceId);
    for (const [target, config] of this.configurations) {
      try {
        if (config.boundInstanceId() === instanceId) {
          if (this.verified.get(target)?.instanceId === instanceId) this.markConnected(target);
          this.changed();
        }
      } catch (error) {
        this.issues.set(target, (error as Error).message);
      }
    }
  }
  clientReadTools(instanceId: string) {
    if (
      this.disposed ||
      !this.registry.store.instance(instanceId)?.is_open ||
      this.registry.store.instance(instanceId)?.hub_role === "off"
    )
      return;
    for (const [target, config] of this.configurations) {
      try {
        if (config.boundInstanceId() === instanceId) {
          this.verified.set(target, { instanceId, at: new Date().toISOString() });
          this.markConnected(target);
          this.changed();
        }
      } catch (error) {
        this.issues.set(target, (error as Error).message);
      }
    }
  }
  clientDisconnected(clientId: string) {
    const instanceId = this.clients.get(clientId);
    this.clients.delete(clientId);
    if (!instanceId || this.disposed || [...this.clients.values()].includes(instanceId)) return;
    for (const [target, config] of this.configurations) {
      try {
        if (config.boundInstanceId() === instanceId) {
          this.verified.delete(target);
          this.runtime.set(target, {
            state: "reload_required",
            message: "原生 MCP 客户端已断开，可在原生应用中重新加载。",
            checkedAt: new Date().toISOString(),
          });
          this.changed();
        }
      } catch (error) {
        this.issues.set(target, (error as Error).message);
      }
    }
  }
  dispose() {
    this.disposed = true;
    this.clients.clear();
    for (const config of this.configurations.values()) {
      try {
        config.suspend("offline");
      } catch {}
    }
  }
}
