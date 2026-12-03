import { setImmediate as yieldLoop } from "node:timers/promises";
import type { AgentAdapter, HistoryEvent } from "@agentdeck/adapters";
import { HubError, type HubEvent, type HistorySyncStatus } from "@agentdeck/protocol";
import { Store, now } from "../db/store.js";
import { ActiveRegistry } from "../registry/active.js";
import { TaskEngine } from "../orchestrator/engine.js";
import { SqliteHistoryCache } from "./cache.js";

interface Subscription {
  adapter: AgentAdapter;
  active: boolean;
  unsubscribe: () => void;
  dirty: Set<string>;
  deferred: Set<string>;
  revisions: Map<string, string>;
  metadata: Map<string, string>;
  state: HistorySyncStatus;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  controller: AbortController;
  reconcile?: ReturnType<typeof setInterval>;
}

export class HistorySync {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly cache: SqliteHistoryCache;
  constructor(
    private readonly store: Store,
    private readonly registry: ActiveRegistry,
    private readonly engine: TaskEngine,
    private readonly publish: (event: Omit<HubEvent, "sequence">) => void,
  ) {
    this.cache = new SqliteHistoryCache(store);
  }

  start(instanceId: string) {
    const instance = this.registry.requireOpen(instanceId),
      adapter = this.registry.adapters.get(instance.agent_type);
    if (!adapter.listSessions || !adapter.readSessionTurns || !adapter.watchExternalChanges) return;
    adapter.configureHistoryCache?.(this.cache);
    this.stop(instanceId);
    const subscription: Subscription = {
      adapter,
      active: true,
      unsubscribe() {},
      dirty: new Set(["*"]),
      deferred: new Set(),
      revisions: new Map(),
      metadata: new Map(),
      state: { state: "syncing", sessions: 0 },
      controller: new AbortController(),
    };
    this.subscriptions.set(instanceId, subscription);
    subscription.unsubscribe = adapter.watchExternalChanges(
      instanceId,
      (event) => this.changed(instanceId, subscription, event),
      this.scope(instanceId),
    );
    subscription.reconcile = setInterval(() => {
      if (!this.valid(instanceId, subscription)) return;
      subscription.dirty.add("*");
      this.schedule(instanceId, subscription);
    }, 5000);
    subscription.reconcile.unref();
    this.schedule(instanceId, subscription);
  }

  state() {
    return Object.fromEntries(
      [...this.subscriptions.entries()].map(([id, subscription]) => [id, { ...subscription.state }]),
    );
  }
  metrics() {
    return Object.fromEntries(
      [...new Set([...this.subscriptions.values()].map((subscription) => subscription.adapter))].flatMap(
        (adapter) => (adapter.historyMetrics ? [[adapter.agentType, adapter.historyMetrics()]] : []),
      ),
    );
  }
  private scope(instanceId: string) {
    const instance = this.registry.requireOpen(instanceId);
    return {
      workspaceCwd: instance.history_cwd ?? undefined,
      externalSessionIds: this.store
        .sessions(instanceId)
        .flatMap((session) => (session.externalSessionId ? [session.externalSessionId] : [])),
    };
  }
  refresh(instanceId: string) {
    const subscription = this.subscriptions.get(instanceId);
    if (!subscription) return;
    if (!this.store.instance(instanceId)?.is_open) return;
    subscription.adapter.updateHistoryScope?.(instanceId, this.scope(instanceId));
    for (const id of subscription.deferred) subscription.dirty.add(id);
    subscription.deferred.clear();
    subscription.dirty.add("*");
    this.schedule(instanceId, subscription);
  }
  stop(instanceId: string) {
    const subscription = this.subscriptions.get(instanceId);
    if (!subscription) return;
    subscription.active = false;
    subscription.controller.abort(new Error("The history instance was closed."));
    clearTimeout(subscription.timer);
    clearInterval(subscription.reconcile);
    subscription.unsubscribe();
    this.subscriptions.delete(instanceId);
  }
  private valid(instanceId: string, subscription: Subscription) {
    return (
      subscription.active &&
      this.subscriptions.get(instanceId) === subscription &&
      Boolean(this.store.instance(instanceId)?.is_open)
    );
  }
  private changed(instanceId: string, subscription: Subscription, event: HistoryEvent) {
    if (!this.valid(instanceId, subscription)) return;
    if (event.type === "recovered") {
      subscription.state = { ...subscription.state, state: "syncing", error: undefined };
      subscription.dirty.add("*");
      this.schedule(instanceId, subscription);
      return;
    }
    if (event.type === "diagnostic") {
      subscription.state = { ...subscription.state, state: "error", error: event.message };
      this.publish({ type: "history", instanceId });
      return;
    }
    if (event.type === "removed" && event.externalSessionId) {
      const session = this.store.get(
        "SELECT session_id FROM sessions WHERE instance_id=? AND external_session_id=?",
        instanceId,
        event.externalSessionId,
      );
      if (session) this.store.removeExternalHistory(session.session_id);
      subscription.metadata.delete(event.externalSessionId);
      this.publish({ type: "history", instanceId });
      return;
    }
    subscription.dirty.add(event.externalSessionId ?? "*");
    this.schedule(instanceId, subscription);
  }
  private schedule(instanceId: string, subscription: Subscription) {
    if (!subscription.active || subscription.timer || subscription.running) return;
    subscription.timer = setTimeout(() => {
      subscription.timer = undefined;
      subscription.running = this.synchronize(instanceId, subscription)
        .catch((error) => {
          if (this.valid(instanceId, subscription)) {
            subscription.state = { ...subscription.state, state: "error", error: (error as Error).message };
            this.publish({ type: "history", instanceId });
          }
        })
        .finally(() => {
          subscription.running = undefined;
          if (subscription.dirty.size) this.schedule(instanceId, subscription);
        });
    }, 35);
  }
  private ownSessionBusy(instanceId: string, externalId?: string) {
    for (const [id] of this.engine.live) {
      const task = this.store.task(id);
      if (task?.target_instance_id !== instanceId) continue;
      const session = this.store.session(task.target_session_id);
      if (externalId ? session?.externalSessionId === externalId : !session?.externalSessionId) return true;
    }
    return false;
  }
  private async synchronize(instanceId: string, subscription: Subscription) {
    const wanted = new Set(subscription.dirty);
    subscription.dirty.clear();
    const sessions = await subscription.adapter.listSessions!(instanceId);
    if (!this.valid(instanceId, subscription)) return;
    let updated = false;
    for (const metadata of sessions) {
      const id = metadata.externalSessionId;
      if (!id || (!wanted.has("*") && !wanted.has(id))) continue;
      const existing = this.store.get(
        "SELECT session_id FROM sessions WHERE instance_id=? AND external_session_id=?",
        instanceId,
        id,
      );
      if (this.ownSessionBusy(instanceId, id) || (!existing && this.ownSessionBusy(instanceId))) {
        subscription.deferred.add(id);
        continue;
      }
      const native = subscription.adapter.readNativeHistory
        ? await subscription.adapter.readNativeHistory(instanceId, id)
        : undefined;
      if (subscription.adapter.readNativeHistory && !native) continue;
      if (native?.unchanged) continue;
      const turns = native?.turns ?? (await subscription.adapter.readSessionTurns!(instanceId, id));
      if (!this.valid(instanceId, subscription)) return;
      if (this.ownSessionBusy(instanceId, id) || (!existing && this.ownSessionBusy(instanceId))) {
        subscription.deferred.add(id);
        continue;
      }
      const currentMetadata =
        native?.metadata ?? subscription.adapter.readSessionMeta?.(instanceId, id) ?? metadata;
      const changed = turns
        .filter(
          (turn) => subscription.revisions.get(`${id}:${turn.externalTurnId}:${turn.role}`) !== turn.revision,
        )
        .map((turn) => ({ ...turn, toolSteps: [...turn.toolSteps], touchedFiles: [...turn.touchedFiles] }));
      const fingerprint = JSON.stringify(currentMetadata);
      let importedId = existing?.session_id as string | undefined;
      try {
        if (changed.length || subscription.metadata.get(id) !== fingerprint) {
          if (!changed.length)
            importedId = (await this.store.importHistory(instanceId, currentMetadata, [])).sessionId;
          for (let offset = 0; offset < changed.length; offset += 20) {
            if (!this.valid(instanceId, subscription)) return;
            importedId = (
              await this.store.importHistory(
                instanceId,
                currentMetadata,
                changed.slice(offset, offset + 20),
                offset + 20 >= changed.length,
                subscription.controller.signal,
              )
            ).sessionId;
            await yieldLoop();
          }
          updated = true;
        }
        if (!this.valid(instanceId, subscription)) return;
        if (native && importedId) {
          if (native.complete) this.store.reconcileHistory(importedId, native.turns);
          await native.acknowledge(importedId);
        }
        subscription.metadata.set(id, fingerprint);
        for (const turn of changed)
          subscription.revisions.set(`${id}:${turn.externalTurnId}:${turn.role}`, turn.revision);
      } catch (error) {
        if (!(error instanceof HubError) || error.code !== "HISTORY_CACHE_STALE" || !native) throw error;
        native.invalidate();
        subscription.dirty.add(id);
      }
      await yieldLoop();
    }
    if (!this.valid(instanceId, subscription)) return;
    const current = this.registry.requireOpen(instanceId);
    const currentSession = current.active_session_id
      ? this.store.session(current.active_session_id)
      : undefined;
    const latest = this.store.sessions(instanceId).find((session) => session.status !== "unavailable");
    if (
      latest &&
      (!currentSession ||
        (latest.updatedAt > currentSession.updatedAt &&
          !this.ownSessionBusy(instanceId, currentSession.externalSessionId ?? undefined)))
    ) {
      this.store.run("UPDATE sessions SET is_tab_open=1 WHERE session_id=?", latest.sessionId);
      this.store.run(
        "UPDATE agent_instances SET active_session_id=? WHERE instance_id=?",
        latest.sessionId,
        instanceId,
      );
      updated = true;
    }
    subscription.state = {
      ...subscription.state,
      state: subscription.state.error ? "error" : "ready",
      sessions: sessions.length,
      syncedAt: now(),
    };
    if (updated || subscription.state.state === "ready") this.publish({ type: "history", instanceId });
    this.engine.pump();
  }
  async dispose() {
    const running = [...this.subscriptions.values()].flatMap((subscription) =>
      subscription.running ? [subscription.running] : [],
    );
    for (const id of [...this.subscriptions.keys()]) this.stop(id);
    await Promise.allSettled(running);
  }
}
