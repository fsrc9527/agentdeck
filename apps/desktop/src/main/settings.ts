import type { DesktopSettings } from "../preload/types.js";

export function normalizeSettings(value: unknown): DesktopSettings {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    theme: ["system", "light", "dark"].includes(String(input.theme))
      ? (input.theme as DesktopSettings["theme"])
      : "system",
    autoLaunchDesktop: typeof input.autoLaunchDesktop === "boolean" ? input.autoLaunchDesktop : true,
  };
}
