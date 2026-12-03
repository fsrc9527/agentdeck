import { useEffect, useState, type ReactNode, type MouseEvent } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  Crown,
  FolderOpen,
  History,
  Layers3,
  Loader2,
  Minus,
  PanelTop,
  Plus,
  ScanLine,
  Settings2,
  Square,
  Unplug,
  X,
} from "lucide-react";
import { isNativeSetupTarget, type AgentInstanceSummary } from "@agentdeck/protocol";
import { DesktopIcon } from "./DesktopIcon.js";
import { busStatus, chooseDirectory, message, roleNames, useDeck } from "./store.js";
import brandIcon from "../../build/icon.svg?no-inline";

function BrandMark() {
  return <img className="brand-mark" src={brandIcon} width={18} height={18} alt="" draggable={false} />;
}

export function IconButton({
  title,
  children,
  onClick,
  disabled,
  className = "",
}: {
  title: string;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={"icon-button " + className}
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
function openMenu(instanceId: string, left: number, top: number) {
  useDeck.setState({
    menu: {
      instanceId,
      left: Math.max(8, Math.min(left, window.innerWidth - 254)),
      top: Math.max(43, Math.min(top, window.innerHeight - 295)),
    },
  });
}
function RoleControl({ agent }: { agent: AgentInstanceSummary }) {
  const { action, bus } = useDeck();
  const [busy, setBusy] = useState(false);
  const target = isNativeSetupTarget(agent.agentType) ? agent.agentType : undefined;
  const view = target ? bus[target] : undefined;
  const status = busStatus(agent, view);
  const enrolled = view?.installed && view.instanceId === agent.instanceId;
  return (
    <div className="role-control">
      {(!target || status.tone !== "pending") && (
        <i className="bus-dot" data-tone={status.tone} title={status.label} aria-label={status.label} />
      )}
      <select
        aria-label="协作角色"
        value={agent.hubRole}
        onChange={(event) => {
          void action("role", { instanceId: agent.instanceId, role: event.target.value }).catch(() => {});
        }}
      >
        {Object.entries(roleNames).map(([role, label]) => (
          <option key={role} value={role}>
            {label}
          </option>
        ))}
      </select>
      {target && status.tone === "pending" && (
        <button
          className="bus-enable"
          type="button"
          disabled={busy}
          title={status.label}
          onClick={() => {
            if (view?.conflict) {
              useDeck.setState({ menu: null, dialog: "settings", busFocusTarget: target });
              return;
            }
            setBusy(true);
            void action(
              enrolled ? "setup_reload" : "setup_install",
              enrolled ? { target } : { target, instanceId: agent.instanceId },
            )
              .catch(() => {})
              .finally(() => setBusy(false));
          }}
        >
          {busy && <Loader2 size={11} className="spin" />}
          {view?.conflict ? "查看总线设置" : enrolled ? "重连" : "启用总线"}
        </button>
      )}
    </div>
  );
}

export function TitleBar() {
  const { selectedAgent, data, windows, centerOpen } = useDeck();
  const selected = data.agents.find((agent) => agent.instanceId === selectedAgent);
  const binding = windows.bindings.find((binding) => binding.instanceId === selectedAgent);
  const approved = data.tasks.filter((task) => task.status === "waiting_approval").length;
  const active = data.tasks.filter((task) => task.status === "running" || task.status === "queued");
  const latest = active.find((task) => task.latest_step) ?? active[0];
  const [clock, setClock] = useState(Date.now());
  useEffect(() => {
    if (!active.length) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active.length]);
  const seconds = latest
    ? Math.max(0, Math.floor((clock - Date.parse(latest.started_at ?? latest.created_at)) / 1000))
    : 0;
  const step =
    latest &&
    (latest.latest_step?.toolName ?? (latest.status === "queued" ? "排队" : "运行中")) +
      " · " +
      seconds +
      "s";
  return (
    <header className="titlebar">
      <div className="brand">
        <BrandMark />
        <strong>AgentDeck</strong>
      </div>
      {selected && (
        <button
          className="desktop-menu-trigger"
          aria-label="当前 Desktop 菜单"
          onClick={(event) => {
            if (useDeck.getState().menu) {
              useDeck.setState({ menu: null });
              return;
            }
            const rect = event.currentTarget.getBoundingClientRect();
            openMenu(selected.instanceId, rect.left, rect.bottom + 6);
          }}
        >
          <DesktopIcon agentType={selected.agentType} size={16} />
          <span className="desktop-name">{selected.displayName}</span>
          <small>
            {binding?.state === "connected"
              ? { embedded: "已嵌入", docked: "已贴合", switch_only: "独立窗口" }[binding.mode]
              : "待捕捉"}
          </small>
          <ChevronDown size={13} />
        </button>
      )}
      <div className="title-spacer" />
      {selected && <RoleControl key={selected.instanceId} agent={selected} />}
      <button
        className="center-capsule"
        data-active={active.length > 0}
        data-approval={approved > 0}
        aria-label="协作中心"
        aria-expanded={centerOpen}
        aria-controls="collaboration-center"
        onClick={() => useDeck.setState({ centerOpen: !centerOpen, menu: null })}
      >
        {active.length ? <i className="running-dot" /> : <Layers3 size={14} />}
        <span>{active.length ? "进行中 " + active.length : "协作中心"}</span>
        {step && <small title={step}>{step}</small>}
        {approved > 0 ? (
          <b className="approval-badge">!{approved}</b>
        ) : (
          !active.length && <b>{data.agents.length}</b>
        )}
      </button>
      <div className="window-buttons">
        <IconButton title="最小化" onClick={() => void window.agentdeck.window("minimize")}>
          <Minus size={15} />
        </IconButton>
        <IconButton title="最大化或还原" onClick={() => void window.agentdeck.window("maximize")}>
          <Square size={12} />
        </IconButton>
        <IconButton
          title="关闭 AgentDeck"
          className="window-close"
          onClick={() => void window.agentdeck.window("close")}
        >
          <X size={16} />
        </IconButton>
      </div>
    </header>
  );
}

export function Sidebar() {
  const { data, selectedAgent, setSelected } = useDeck();
  return (
    <nav className="desktop-rail" aria-label="已打开的 Desktop">
      <div className="rail-items">
        {data.agents.map((agent, index) => {
          const title = agent.displayName + (index < 8 ? " · Ctrl+" + (index + 1) : "");
          return (
            <button
              key={agent.instanceId}
              aria-label={agent.displayName}
              title={title}
              aria-current={agent.instanceId === selectedAgent ? "page" : undefined}
              onClick={() => setSelected(agent.instanceId)}
              onContextMenu={(event: MouseEvent) => {
                event.preventDefault();
                openMenu(agent.instanceId, event.clientX, event.clientY);
              }}
              className="rail-entry"
              data-agent={agent.agentType}
            >
              <DesktopIcon agentType={agent.agentType} size={28} />
              {agent.hubRole === "master" && <Crown className="rail-crown" size={13} aria-label="Master" />}
              {agent.status === "running" && <i className="rail-status running-dot" />}
              {agent.status === "waiting_approval" && <i className="rail-status approval-dot" />}
            </button>
          );
        })}
      </div>
      <div className="rail-footer">
        <IconButton title="打开 Desktop" onClick={() => useDeck.setState({ dialog: "open", menu: null })}>
          <Plus size={21} />
        </IconButton>
        <IconButton
          title="设置"
          onClick={() => useDeck.setState({ dialog: "settings", busFocusTarget: null, menu: null })}
        >
          <Settings2 size={18} />
        </IconButton>
      </div>
    </nav>
  );
}

export function DesktopMenu() {
  const { menu, data, windows, action, windowAction, showHistory } = useDeck();
  const agent = data.agents.find((agent) => agent.instanceId === menu?.instanceId);
  if (!menu || !agent) return null;
  const instanceId = agent.instanceId;
  const binding = windows.bindings.find((binding) => binding.instanceId === instanceId);
  const close = () => useDeck.setState({ menu: null });
  const perform = (run: () => unknown) => {
    close();
    void run();
  };
  return (
    <>
      <div className="menu-backdrop" onPointerDown={close} />
      <section
        className="desktop-menu"
        role="dialog"
        aria-label={agent.displayName + " 窗口操作"}
        style={{ left: menu.left, top: menu.top }}
      >
        <RoleControl agent={agent} />
        {binding && (
          <button
            onClick={() =>
              perform(() =>
                windowAction({
                  action: "mode",
                  instanceId,
                  mode: binding.preference === "switch_only" ? undefined : "switch_only",
                }),
              )
            }
          >
            <PanelTop size={15} />
            {binding.preference === "switch_only" ? "嵌入到主界面" : "拆分为独立窗口"}
          </button>
        )}
        {binding && binding.mode !== "embedded" && binding.preference === "embedded" && (
          <button
            onClick={() => perform(() => windowAction({ action: "mode", instanceId, mode: "embedded" }))}
          >
            <PanelTop size={15} />
            重试嵌入
          </button>
        )}
        {binding && (
          <button onClick={() => perform(() => windowAction({ action: "activate", instanceId }))}>
            <ArrowUpRight size={15} />
            聚焦原窗口
          </button>
        )}
        {!binding && (
          <button onClick={() => perform(() => windowAction({ action: "capture", instanceId }))}>
            <ScanLine size={15} />
            自动捕捉
          </button>
        )}
        <button onClick={() => useDeck.setState({ menu: null, dialog: "picker", pickerAgent: instanceId })}>
          <PanelTop size={15} />
          {binding ? "切换其他窗口" : "手动选择窗口"}
        </button>
        <button onClick={() => showHistory(instanceId)}>
          <History size={15} />
          查看同步会话记录
        </button>
        <button
          title={agent.workspaceCwd ?? undefined}
          onClick={() =>
            perform(async () => {
              try {
                const cwd = await chooseDirectory();
                if (cwd) await action("workspace", { instanceId, cwd });
              } catch (error) {
                useDeck.getState().setError(message(error));
              }
            })
          }
        >
          <FolderOpen size={15} />
          设置委派工作目录
        </button>
        <button
          className="stop"
          onClick={() => perform(() => action("close", { instanceId }).catch(() => {}))}
        >
          <Unplug size={15} />
          关闭实例并恢复窗口
        </button>
      </section>
    </>
  );
}
