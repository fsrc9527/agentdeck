import { expect, it, vi } from "vitest";
import { subscribeToHub, useDeck } from "../../src/renderer/store.js";
import type { HubEvent } from "@agentdeck/protocol";
import type { DesktopState } from "../../src/preload/types.js";

it("records backend navigation without activating an external application", async () => {
  vi.useFakeTimers();
  const previous = useDeck.getState();
  const openDesktop = vi.fn(async () => {});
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
      openDesktop,
      installations: async () => [],
      state: async () => data,
      bus: async () => ({}),
      settings: async () => ({ theme: "system", alwaysOnTop: true, panelMode: "expanded" }),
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
    expect(openDesktop).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    useDeck.setState(previous);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
