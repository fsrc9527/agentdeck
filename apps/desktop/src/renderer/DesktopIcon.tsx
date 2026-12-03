import { desktopIconContent } from "../preload/desktop-icon.js";
import { useDeck } from "./store.js";

export function DesktopIcon({ agentType, size, icon }: { agentType: string; size: number; icon?: string }) {
  const cached = useDeck((state) => state.windows.icons[agentType]);
  const content = desktopIconContent(agentType, cached ?? icon);
  if (content.url)
    return (
      <img
        className="desktop-logo"
        data-agent={agentType}
        src={content.url}
        width={size}
        height={size}
        alt=""
        draggable={false}
      />
    );
  return (
    <span
      className="desktop-mark"
      data-agent={agentType}
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }}
    >
      {content.mark}
    </span>
  );
}
