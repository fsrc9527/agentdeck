import { useState, type ButtonHTMLAttributes } from "react";
import {
  Activity,
  ArrowUpRight,
  ChevronDown,
  ChevronsDownUp,
  CircleHelp,
  Ellipsis,
  Link2,
  Loader2,
  Minus,
  Pin,
  Plus,
  Send,
  Settings2,
  X,
} from "lucide-react";
import { isNativeSetupTarget, type AgentInstanceSummary, type HubRole } from "@agentdeck/protocol";
import brandIcon from "../../build/icon.svg?no-inline";
import type { PanelMode } from "../preload/types.js";
import { DesktopIcon } from "./DesktopIcon.js";
import { activeStatuses, busStatus, message, roleNames, taskStatusNames, useDeck } from "./store.js";

export function IconButton({
  title,
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { title: string }) {
  return (
    <button
      type="button"
      className={"icon-button " + className}
      title={title}
      aria-label={title}
      {...props}
    />
  );
}

function Brand() {
  return (
    <div className="brand">
      <img src={brandIcon} width={25} height={25} alt="" draggable={false} />
      <strong>AgentDeck</strong>
    </div>
  );
}

function changeMode(panelMode: PanelMode) {
  void window.agentdeck.settings({ panelMode }).catch((error) => useDeck.getState().setError(message(error)));
}

export function CollapsedPanel() {
  const tasks = useDeck((state) => state.data.tasks);
  const error = useDeck((state) => state.error);
  const approvals = tasks.filter((task) => task.status === "waiting_approval").length;
  const active = tasks.filter((task) => activeStatuses.has(task.status)).length;
  const tone = approvals ? "approval" : error ? "error" : active ? "running" : "idle";
  const label = approvals
    ? `${approvals} 项待审批`
    : error
      ? "需要查看"
      : active
        ? `${active} 项进行中`
        : "待命";
  return (
    <header className="titlebar compact-shell" aria-label="AgentDeck 浮条">
      <Brand />
      <span className="compact-status" data-tone={tone} role="status" title={error ?? label}>
        <i aria-hidden="true" />
        {label}
      </span>
      <IconButton
        title="展开浮窗"
        className="expand-toggle"
        aria-expanded={false}
        data-panel-toggle
        onClick={() => changeMode("expanded")}
      >
        <ChevronDown size={17} />
      </IconButton>
    </header>
  );
}

export function TitleBar() {
  const pinned = useDeck((state) => state.settings.alwaysOnTop);
  const togglePin = () => {
    void window.agentdeck
      .settings({ alwaysOnTop: !pinned })
      .catch((error) => useDeck.getState().setError(message(error)));
  };
  return (
    <header className="titlebar">
      <Brand />
      <div className="window-buttons">
        <IconButton title="置顶浮窗" aria-pressed={pinned} onClick={togglePin}>
          <Pin size={15} />
        </IconButton>
        <IconButton
          title="设置"
          onClick={() => useDeck.setState({ dialog: "settings", busFocusTarget: null })}
        >
          <Settings2 size={16} />
        </IconButton>
        <IconButton title="最小化" onClick={() => void window.agentdeck.window("minimize")}>
          <Minus size={15} />
        </IconButton>
        <IconButton
          title="收起浮窗"
          aria-expanded={true}
          data-panel-toggle
          onClick={() => changeMode("collapsed")}
        >
          <ChevronsDownUp size={16} />
        </IconButton>
        <IconButton
          title="关闭 AgentDeck"
          className="window-close"
          onClick={() => void window.agentdeck.window("close")}
        >
          <X size={17} />
        </IconButton>
      </div>
    </header>
  );
}

function MasterConnection({ agent }: { agent: AgentInstanceSummary }) {
  const target = isNativeSetupTarget(agent.agentType) ? agent.agentType : null;
  const view = useDeck((state) => (target ? state.bus[target] : undefined));
  const action = useDeck((state) => state.action);
  const [busy, setBusy] = useState(false);
  if (!target) return null;
  if (busStatus(agent, view).tone === "ready")
    return (
      <span className="bus-ready">
        <Link2 size={13} /> 总线已连接
      </span>
    );
  const enrolled = view?.installed && view.instanceId === agent.instanceId;
  const label = view?.conflict ? "处理连接" : enrolled ? "重连总线" : "连接总线";
  return (
    <button
      className="bus-enable"
      title={view?.conflict ?? view?.runtime?.message ?? "在 Master 的原应用中启用 AgentDeck 协作工具"}
      disabled={busy}
      onClick={() => {
        if (view?.conflict) {
          useDeck.setState({ dialog: "settings", busFocusTarget: target });
          return;
        }
        setBusy(true);
        void action(enrolled ? "setup_reload" : "setup_install", { target, instanceId: agent.instanceId })
          .catch(() => {})
          .finally(() => setBusy(false));
      }}
    >
      {busy ? <Loader2 size={13} className="spin" /> : <Link2 size={13} />}
      {label}
    </button>
  );
}

function AgentRow({ agent }: { agent: AgentInstanceSummary }) {
  const { data, action, openDesktop } = useDeck();
  const [busy, setBusy] = useState(false);
  const queued = data.tasks.some(
    (task) => task.target_instance_id === agent.instanceId && task.status === "queued",
  );
  const state = agent.status === "idle" && queued ? "queued" : agent.status;
  const status = {
    idle: "空闲",
    running: "执行中",
    queued: "排队中",
    waiting_approval: "待审批",
    error: "异常",
  }[state];
  return (
    <li
      className="member-row"
      data-role={agent.hubRole}
      data-agent={agent.agentType}
      aria-label={agent.displayName}
    >
      <DesktopIcon agentType={agent.agentType} size={32} />
      <div className="member-label">
        <strong title={agent.displayName}>{agent.displayName}</strong>
        <span className="member-status" data-status={state}>
          <i aria-hidden="true" />
          {status}
          {agent.runningTaskCount > 1 && " · " + agent.runningTaskCount}
        </span>
      </div>
      <div className="role-field">
        <select
          className="member-role"
          aria-label={agent.displayName + " 角色"}
          value={agent.hubRole}
          disabled={busy}
          onChange={(event) => {
            setBusy(true);
            void action("role", { instanceId: agent.instanceId, role: event.target.value as HubRole })
              .catch(() => {})
              .finally(() => setBusy(false));
          }}
        >
          {["off", "read_only"].includes(agent.hubRole) && (
            <option value={agent.hubRole}>{roleNames[agent.hubRole]}</option>
          )}
          <option value="master">Master</option>
          <option value="worker">Worker</option>
        </select>
        <ChevronDown size={13} aria-hidden="true" />
      </div>
      {agent.agentType !== "mock" && (
        <IconButton title={"打开 " + agent.displayName} onClick={() => void openDesktop(agent.instanceId)}>
          <ArrowUpRight size={16} />
        </IconButton>
      )}
      <IconButton
        title={agent.displayName + " 详情"}
        onClick={() => useDeck.setState({ dialog: "member", memberId: agent.instanceId })}
      >
        <Ellipsis size={17} />
      </IconButton>
      {agent.hubRole === "master" && isNativeSetupTarget(agent.agentType) && (
        <div className="master-connection">
          <MasterConnection agent={agent} />
        </div>
      )}
    </li>
  );
}

export function Team() {
  const { agents } = useDeck((state) => state.data);
  const master = agents.find((agent) => agent.hubRole === "master");
  const workers = agents.filter((agent) => agent.hubRole === "worker");
  const other = agents.filter((agent) => agent !== master && agent.hubRole !== "worker");
  return (
    <section className="team" aria-label="协作成员">
      <div className="section-heading">
        <h1>协作成员</h1>
        <button className="secondary small add-desktop" onClick={() => useDeck.setState({ dialog: "open" })}>
          <Plus size={15} /> 添加 Desktop
        </button>
      </div>
      <h2>指挥员</h2>
      {master ? (
        <ul className="member-list master-list">
          <AgentRow agent={master} />
        </ul>
      ) : (
        <p className="member-placeholder">
          <CircleHelp size={15} />{" "}
          {agents.length ? "将一个成员的角色设为 Master" : "添加一个 Desktop 作为 Master"}
        </p>
      )}
      <h2>
        工作员 <small>{workers.length}</small>
      </h2>
      {workers.length ? (
        <ul className="member-list">
          {workers.map((agent) => (
            <AgentRow key={agent.instanceId} agent={agent} />
          ))}
        </ul>
      ) : (
        <p className="member-placeholder">添加 Worker 后即可派发任务</p>
      )}
      {other.length > 0 && (
        <>
          <h2>其他成员</h2>
          <ul className="member-list">
            {other.map((agent) => (
              <AgentRow key={agent.instanceId} agent={agent} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export function TaskPreview() {
  const { tasks, agents } = useDeck((state) => state.data);
  const task =
    tasks.find((task) => task.status === "waiting_approval") ??
    tasks.find((task) => activeStatuses.has(task.status)) ??
    tasks[0];
  if (!task) return null;
  const worker = agents.find((agent) => agent.instanceId === task.target_instance_id);
  const label = taskStatusNames[task.status];
  return (
    <button
      className="task-preview"
      onClick={() => useDeck.setState({ centerOpen: true, centerTab: "activity" })}
    >
      <Activity size={16} />
      <span>
        <strong>{task.prompt}</strong>
        <small>
          {worker?.displayName ?? "任务"} · {label}
        </small>
      </span>
      <ArrowUpRight size={15} />
    </button>
  );
}

export function PanelFooter() {
  const { data, centerOpen } = useDeck();
  const count = data.tasks.filter((task) => activeStatuses.has(task.status)).length;
  const approvals = data.tasks.filter((task) => task.status === "waiting_approval").length;
  return (
    <footer className="panel-footer">
      <button
        className="secondary center-capsule"
        aria-label="协作中心"
        aria-expanded={centerOpen}
        aria-controls="collaboration-center"
        data-active={count > 0}
        data-approval={approvals > 0}
        onClick={() => useDeck.setState({ centerOpen: true, centerTab: "activity" })}
      >
        <Activity size={16} /> 活动 {count > 0 && <span className="activity-count">{count}</span>}
      </button>
      <button
        className="primary"
        disabled={!data.agents.some((agent) => agent.hubRole === "worker")}
        onClick={() => useDeck.setState({ dialog: "dispatch", dispatchTarget: null })}
      >
        <Send size={14} /> 派任务
      </button>
    </footer>
  );
}
