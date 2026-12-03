import { HubError } from "@agentdeck/protocol";
import { MockAdapter } from "./mock/index.js";
import { createDshAdapter } from "./dsh/index.js";
import { createOpenCodeAdapter } from "./opencode/index.js";
import { ClaudeCodeAdapter } from "./claude-code/index.js";
import { QoderCnAdapter } from "./qoder-cn/index.js";
import { CodexAdapter } from "./codex/index.js";
import { AntigravityAdapter } from "./antigravity/index.js";
import { WorkBuddyAdapter } from "./workbuddy/index.js";
import { ZCodeAdapter } from "./zcode/index.js";
import type { AgentAdapter } from "./types.js";
import { WarmPool } from "./warm-pool.js";

export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();
  constructor(adapters: AgentAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }
  register(adapter: AgentAdapter) {
    this.adapters.set(adapter.agentType, adapter);
  }
  get(agentType: string) {
    const adapter = this.adapters.get(agentType);
    if (!adapter)
      throw new HubError(
        "ADAPTER_NOT_AVAILABLE",
        `The ${agentType} adapter is unavailable.`,
        "Check the installation diagnostic panel.",
      );
    return adapter;
  }
  list() {
    return [...this.adapters.values()];
  }
  async dispose() {
    await Promise.allSettled(this.list().map((adapter) => adapter.dispose?.()));
  }
}

export function createMockRegistry(duration = 120) {
  return new AdapterRegistry([new MockAdapter(duration)]);
}
export function createNativeRegistry() {
  const idleSeconds = Number(process.env.AGENTDECK_IDLE_TTL_SEC ?? 180),
    maxIdle = Number(process.env.AGENTDECK_MAX_IDLE_WORKERS ?? 6);
  const pool = new WarmPool(idleSeconds * 1000, maxIdle);
  return new AdapterRegistry([
    new AntigravityAdapter(),
    new CodexAdapter(pool),
    new ClaudeCodeAdapter(),
    createOpenCodeAdapter(pool),
    new QoderCnAdapter(),
    createDshAdapter(pool),
    new WorkBuddyAdapter(),
    new ZCodeAdapter(pool),
  ]);
}
