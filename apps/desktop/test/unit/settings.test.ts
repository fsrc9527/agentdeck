import { expect, it } from "vitest";
import { normalizeSettings } from "../../src/main/settings.js";

it("provides only shell appearance and auto launch defaults", () => {
  expect(normalizeSettings(null)).toEqual({ theme: "system", autoLaunchDesktop: true });
  expect(normalizeSettings({ theme: "unknown", autoLaunchDesktop: "false", unexpected: 10 })).toEqual({
    theme: "system",
    autoLaunchDesktop: true,
  });
});
it("preserves the user's explicit theme and automatic launch preference", () => {
  expect(normalizeSettings({ theme: "dark", autoLaunchDesktop: false })).toEqual({
    theme: "dark",
    autoLaunchDesktop: false,
  });
});
