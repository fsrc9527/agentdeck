const marks: Record<string, string> = {
  antigravity: "Ag",
  codex: "Cx",
  "claude-code": "Cl",
  opencode: "Oc",
  "qoder-cn": "Qd",
  dsh: "Dh",
  workbuddy: "Wb",
  zcode: "Zc",
  mock: "M",
};

export function isDesktopIconUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 65536) return false;
  const png = /^data:image\/png;base64,(iVBORw0KGgoAAAANSUhEUg[A-Za-z0-9+/]*={0,2})$/.exec(value);
  return Boolean(png?.[1] && png[0] === value && png[1].length % 4 === 0);
}

export function desktopIconContent(agentType: string, candidate: unknown) {
  return isDesktopIconUrl(candidate)
    ? { url: candidate }
    : { mark: Object.hasOwn(marks, agentType) ? marks[agentType] : "A" };
}
