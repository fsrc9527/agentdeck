import { createHash, randomBytes, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { AdapterRegistry } from "@agentdeck/adapters";
import {
  HubError,
  hubRoles,
  type AgentInstanceSummary,
  type HubIdentity,
  type HubRole,
} from "@agentdeck/protocol";
import { Store, now } from "../db/store.js";
import { forgetSecret, registerSecret } from "../db/redact.js";

export function workspace(path: string) {
  if (!isAbsolute(path)) throw new HubError("INVALID_WORKSPACE", "Choose an absolute project directory.");
  const cwd = realpathSync(path);
  if (!statSync(cwd).isDirectory())
    throw new HubError("INVALID_WORKSPACE", "The project path must be a directory.");
  return cwd;
}

export class ActiveRegistry {
  private readonly identities = new Map<string, { token: string; identity: HubIdentity }>();
  constructor(
    readonly store: Store,
    readonly adapters: AdapterRegistry,
    readonly multipleMasters = false,
  ) {}

  open(input: {
    agentType: string;
    cwd?: string;
    displayName?: string;
    instanceId?: string;
    role?: HubRole;
  }) {
    this.adapters.get(input.agentType);
    const role = input.role ?? "off";
    this.validateRole(role);
    const instanceId = input.instanceId ?? `${input.agentType}:${randomUUID().slice(0, 8)}`;
    const previous = this.store.instance(instanceId);
    if (previous?.is_open)
      throw new HubError("INSTANCE_ALREADY_OPEN", "This Agent instance is already open.");
    if (previous && previous.agent_type !== input.agentType)
      throw new HubError("INSTANCE_TYPE_MISMATCH", "Reopen this instance using its original Agent type.");
    const recent =
      previous?.workspace_cwd ??
      this.store.get(
        "SELECT workspace_cwd FROM agent_instances WHERE workspace_cwd IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
      )?.workspace_cwd;
    let cwd: string;
    if (input.cwd) cwd = workspace(input.cwd);
    else {
      try {
        cwd = workspace(recent ?? homedir());
      } catch {
        cwd = workspace(homedir());
      }
    }
    const token = this.issue({ instanceId });
    this.store.transaction(() => {
      this.transferMaster(role, instanceId);
      this.store.run(
        `INSERT INTO agent_instances(instance_id,agent_type,display_name,is_open,hub_role,workspace_cwd,history_cwd,auth_token_hash,updated_at,sort_order)
        VALUES(?,?,?,1,?,?,?,?,?,(SELECT COALESCE(MAX(sort_order)+1,0) FROM agent_instances))
        ON CONFLICT(instance_id) DO UPDATE SET is_open=1,hub_role=excluded.hub_role,workspace_cwd=excluded.workspace_cwd,
        history_cwd=excluded.history_cwd,auth_token_hash=excluded.auth_token_hash,updated_at=excluded.updated_at`,
        instanceId,
        input.agentType,
        input.displayName ?? input.agentType,
        role,
        cwd,
        input.cwd ? cwd : (previous?.history_cwd ?? null),
        hash(token),
        now(),
      );
      this.store.audit("human", "open", instanceId, { role });
    });
    return this.summary(instanceId);
  }

  setWorkspace(id: string, path: string) {
    this.requireOpen(id);
    const cwd = workspace(path);
    this.store.run(
      "UPDATE agent_instances SET workspace_cwd=?,history_cwd=?,updated_at=? WHERE instance_id=?",
      cwd,
      cwd,
      now(),
      id,
    );
    return this.summary(id);
  }

  issue(identity: HubIdentity) {
    const token = randomBytes(32).toString("base64url");
    this.identities.set(hash(token), { token, identity });
    registerSecret(token);
    return token;
  }

  credentials(instanceId: string) {
    this.requireOpen(instanceId);
    const found = [...this.identities.values()].find(
      (entry) => entry.identity.instanceId === instanceId && !entry.identity.taskId,
    );
    if (!found) throw new HubError("AUTH_REQUIRED", "Reopen the Agent to obtain fresh credentials.");
    return found.token;
  }

  authenticate(token: string | undefined): HubIdentity {
    const entry = token ? this.identities.get(hash(token)) : undefined;
    if (!entry)
      throw new HubError(
        "AUTH_REQUIRED",
        "The Agent token is missing, expired, or invalid.",
        "Reconnect the Agent from AgentDeck.",
      );
    this.requireOpen(entry.identity.instanceId);
    if (entry.identity.taskId) {
      const task = this.store.task(entry.identity.taskId);
      if (task?.status !== "running")
        throw new HubError("TASK_NOT_RUNNING", "This task credential has expired.");
    }
    return entry.identity;
  }

  revoke(instanceId: string, taskId?: string) {
    for (const [digest, entry] of this.identities) {
      if (
        entry.identity.instanceId === instanceId &&
        (taskId === undefined || entry.identity.taskId === taskId)
      ) {
        forgetSecret(entry.token);
        this.identities.delete(digest);
      }
    }
  }

  requireOpen(id: string) {
    const instance = this.store.instance(id);
    if (!instance?.is_open)
      throw new HubError(
        "AGENT_NOT_OPEN",
        `Agent ${id} is outside the active pool.`,
        "Add it explicitly to the collaboration panel.",
      );
    return instance;
  }

  requireAccess(identity: HubIdentity, master = false) {
    if (identity.admin) return;
    const caller = this.requireOpen(identity.instanceId);
    if (caller.hub_role === "off" || (master && caller.hub_role !== "master")) {
      throw new HubError(
        master ? "MASTER_REQUIRED" : "HUB_DISABLED",
        master
          ? "This action requires the Master role."
          : "Enable Read-Only or Master collaboration for this Agent.",
        "Change the role in AgentDeck.",
      );
    }
  }

  setRole(id: string, role: HubRole) {
    this.requireOpen(id);
    this.validateRole(role);
    this.store.transaction(() => {
      this.transferMaster(role, id);
      this.store.run(
        "UPDATE agent_instances SET hub_role=?,updated_at=? WHERE instance_id=?",
        role,
        now(),
        id,
      );
      this.store.audit("human", "set_role", id, { role });
    });
    return this.summary(id);
  }

  private validateRole(role: HubRole) {
    if (!hubRoles.includes(role))
      throw new HubError("INVALID_ROLE", "Choose a supported collaboration role.");
  }

  private transferMaster(role: HubRole, nextId: string) {
    if (role === "master" && !this.multipleMasters)
      this.store.run(
        "UPDATE agent_instances SET hub_role='worker',updated_at=? WHERE is_open=1 AND hub_role='master' AND instance_id<>?",
        now(),
        nextId,
      );
  }

  close(id: string) {
    this.requireOpen(id);
    this.store.run(
      "UPDATE agent_instances SET is_open=0,hub_role='off',updated_at=? WHERE instance_id=?",
      now(),
      id,
    );
    this.revoke(id);
    this.store.audit("human", "close", id);
  }

  summary(id: string): AgentInstanceSummary {
    const instance = this.requireOpen(id);
    const sessions = this.store.sessions(id, true);
    const current = sessions.find((session) => session.sessionId === instance.active_session_id);
    const tasks = this.store.all<{ status: string; count: number }>(
      "SELECT status,COUNT(*) AS count FROM dispatch_tasks WHERE target_instance_id=? AND status IN ('running','waiting_approval') GROUP BY status",
      id,
    );
    const running = tasks.find((task) => task.status === "running")?.count ?? 0;
    const waiting = tasks.find((task) => task.status === "waiting_approval")?.count ?? 0;
    return {
      instanceId: id,
      agentType: instance.agent_type,
      displayName: instance.display_name,
      status: waiting ? "waiting_approval" : running ? "running" : "idle",
      hubRole: instance.hub_role,
      workspaceCwd: instance.workspace_cwd,
      activeSessionId: current?.sessionId ?? null,
      activeSessionTitle: current?.title ?? null,
      openTabCount: sessions.length,
      runningTaskCount: running,
      currentModel: current?.currentModel ?? null,
      currentEffort: current?.currentEffort ?? null,
      supportsMultiSession: true,
      lastActivityAt: instance.updated_at,
    };
  }
  list() {
    return this.store.instances().map((instance) => this.summary(instance.instance_id));
  }
}

function hash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
