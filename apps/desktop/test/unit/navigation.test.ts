import { expect, it, vi } from "vitest";
import { subscribeToHub, useDeck } from "../../src/renderer/store.js";
import type { HubEvent } from "@agentdeck/protocol";
import type { DesktopState } from "../../src/preload/types.js";

it("routes backend navigation through the same Desktop selector as the sidebar", async () => {
  vi.useFakeTimers();
  const previous = useDeck.getState();
  const nativeWindows = vi.fn(async () => ({ supported: true, bindings: [], captures: {} }));
  const data = {
    agents: [{ instanceId: "test" }],
    recentInstances: [],
    tasks: [],
    worktrees: [],
    sessions: [],
    board: [],
    sequence: 1,
  } as unknown as DesktopState;
  let receive: (event: HubEvent) => void = () => {};
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  vi.stubGlobal("window", {
    agentdeck: {
      nativeWindows,
      state: async () => data,
      bus: async () => ({}),
      settings: async () => ({ theme: "system", autoLaunchDesktop: true }),
      onEvent: (handler: typeof receive) => {
        receive = handler;
        return () => {};
      },
    },
  });
  const unsubscribe = subscribeToHub();
  try {
    await Promise.resolve();
    receive({ type: "navigate", instanceId: "test", sequence: 2 });
    expect(useDeck.getState().selectedAgent).toBe("test");
    expect(nativeWindows).toHaveBeenCalledWith({ action: "select", instanceId: "test" });
  } finally {
    unsubscribe();
    useDeck.setState(previous);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
