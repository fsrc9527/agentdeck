import { expect, it } from "vitest";
import {
  AdapterRegistry,
  MockAdapter,
  type AgentAdapter,
  type AdapterTurnRequest,
} from "@agentdeck/adapters";
import { Store } from "../src/db/store.js";
import { Hub } from "../src/hub.js";

function recorder(agentType: string, supported: boolean) {
  const mock = new MockAdapter(5),
    requests: AdapterTurnRequest[] = [];
  const adapter: AgentAdapter = {
    agentType,
    detectInstallation: () => mock.detectInstallation(),
    discoverCapabilities: async () => ({
      ...(await mock.discoverCapabilities()),
      agentType,
      supportsMcpInjection: supported,
    }),
    startTurn: (request, emit) => {
      requests.push(request);
      return mock.startTurn(request, emit);
    },
    cancelTurn: () => mock.cancelTurn(),
  };
  return { adapter, requests };
}

it("gates operator tools by capability and gives delegated workers no desktop bus credentials", async () => {
  const codex = recorder("codex", true),
    antigravity = recorder("antigravity", false);
  const hub = new Hub(new Store(":memory:"), new AdapterRegistry([codex.adapter, antigravity.adapter]), {
    hubConfig: { runtimeFile: "fixture.json", shimPath: "shim.mjs", nodePath: process.execPath },
  });
  try {
    const ag = await hub.open({ agentType: "antigravity" }),
      cx = await hub.open({ agentType: "codex" });
    hub.setRole(ag.instanceId, "master");
    const directAg = await hub.admin("send", {
      instance_id: ag.instanceId,
      prompt: "Antigravity without injected MCP",
    });
    await hub.engine.wait([directAg.task_id], "all", 5);
    expect(antigravity.requests[0]?.hub).toBeUndefined();
    hub.setRole(cx.instanceId, "master");
    expect(hub.registry.summary(ag.instanceId).hubRole).toBe("read_only");
    const directCx = await hub.admin("send", { instance_id: cx.instanceId, prompt: "Codex operator run" });
    await hub.engine.wait([directCx.task_id], "all", 5);
    expect(codex.requests[0]?.hub?.token).toBeTruthy();
    const delegated = await hub.call(
      "hub_dispatch",
      { instance_id: ag.instanceId, prompt: "Read marker", wait_mode: "sync" },
      hub.registry.authenticate(hub.registry.credentials(cx.instanceId)),
    );
    expect(delegated.status).toBe("succeeded");
    expect(antigravity.requests[1]?.hub).toBeUndefined();
    expect(antigravity.requests[1]?.prompt).toBe("Read marker");
    hub.setRole(ag.instanceId, "master");
    const second = await hub.call(
      "hub_dispatch",
      { instance_id: cx.instanceId, prompt: "Read marker for AG", wait_mode: "sync" },
      hub.registry.authenticate(hub.registry.credentials(ag.instanceId)),
    );
    expect(second.status).toBe("succeeded");
    expect(codex.requests[1]?.hub).toBeUndefined();
  } finally {
    await hub.dispose();
  }
});
