import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  FolderOpen,
  History,
  Loader2,
  RefreshCw,
  Send,
  Unplug,
  Workflow,
  X,
} from "lucide-react";
import { nativeSetupTargets, type NativeSetupTarget } from "@agentdeck/protocol";
import { DesktopIcon } from "./DesktopIcon.js";
import { IconButton } from "./Shell.js";
import { activeStatuses, agentNames, busStatus, message, useDeck } from "./store.js";

export const closeDialog = () =>
  useDeck.setState({ dialog: null, memberId: null, busFocusTarget: null, dispatchTarget: null });

function Dialog({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div
      className="modal-backdrop"
      onPointerDown={(event) => event.target === event.currentTarget && closeDialog()}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-heading">
          <h2>{title}</h2>
          <IconButton title="关闭弹窗" onClick={closeDialog}>
            <X size={17} />
          </IconButton>
        </header>
        {children}
      </section>
    </div>
  );
}

async function chooseFolder() {
  try {
    return await window.agentdeck.chooseDirectory();
  } catch (error) {
    useDeck.getState().setError(message(error));
    return null;
  }
}

function OpenDesktop() {
  const { data, action, installations, detecting, detectInstallations } = useDeck();
  const [busy, setBusy] = useState(false);
  const [cwd, setCwd] = useState("");
  const [role, setRole] = useState<"master" | "worker">(
    data.agents.some((agent) => agent.hubRole === "master") ? "worker" : "master",
  );
  return (
    <Dialog title="添加 Desktop">
      <div className="add-options">
        <label className="form-field">
          <span>角色</span>
          <select value={role} onChange={(event) => setRole(event.target.value as typeof role)}>
            <option value="master">Master · 指挥员</option>
            <option value="worker">Worker · 工作员</option>
          </select>
        </label>
        <IconButton title="刷新应用列表" disabled={detecting} onClick={() => void detectInstallations(true)}>
          <RefreshCw size={15} className={detecting ? "spin" : ""} />
        </IconButton>
      </div>
      <div className="directory-choice">
        <button
          className="text-button"
          title={cwd || "选择委派的项目目录"}
          onClick={() =>
            void chooseFolder().then((path) => {
              if (path) setCwd(path);
            })
          }
        >
          <FolderOpen size={15} />
          {cwd || "委派目录（可选）"}
        </button>
        {cwd && (
          <IconButton title="使用默认目录" onClick={() => setCwd("")}>
            <X size={13} />
          </IconButton>
        )}
      </div>
      {detecting && !installations.length ? (
        <p className="loading">
          <Loader2 size={15} className="spin" /> 正在检测 Desktop…
        </p>
      ) : (
        <div className="desktop-options">
          {installations.map((app) => {
            const active = data.agents.some((agent) => agent.agentType === app.agentType);
            return (
              <button
                key={app.agentType}
                className="desktop-option"
                data-agent={app.agentType}
                disabled={busy || active || !app.installed}
                onClick={() => {
                  const previous = data.recentInstances.find((agent) => agent.agentType === app.agentType);
                  setBusy(true);
                  void action("open", {
                    agentType: app.agentType,
                    displayName: app.name,
                    instanceId: previous?.instanceId,
                    cwd: cwd || undefined,
                    role,
                  })
                    .then(closeDialog)
                    .catch(() => {})
                    .finally(() => setBusy(false));
                }}
              >
                <DesktopIcon agentType={app.agentType} size={28} />
                <span>
                  <strong>{app.name}</strong>
                  <small>{active ? "已加入" : app.installed ? "可添加" : "未检测到安装"}</small>
                </span>
              </button>
            );
          })}
          {!installations.length && <p className="empty-state">应用列表暂不可用。可点刷新重新检测。</p>}
        </div>
      )}
    </Dialog>
  );
}

function MemberDetails({ instanceId }: { instanceId: string }) {
  const { data, action, openDesktop, showHistory } = useDeck();
  const agent = data.agents.find((entry) => entry.instanceId === instanceId);
  const [busy, setBusy] = useState(false);
  if (!agent) return null;
  const hasTask = data.tasks.some(
    (task) =>
      (task.target_instance_id === instanceId || task.caller_instance_id === instanceId) &&
      activeStatuses.has(task.status),
  );
  return (
    <Dialog title={agent.displayName}>
      <div className="member-details">
        <h3>委派目录</h3>
        <button
          className="secondary directory-button"
          disabled={busy}
          title={agent.workspaceCwd ?? undefined}
          onClick={() => {
            setBusy(true);
            void chooseFolder()
              .then((path) => path && action("workspace", { instanceId, cwd: path }))
              .catch(() => {})
              .finally(() => setBusy(false));
          }}
        >
          <FolderOpen size={15} />
          <span>{agent.workspaceCwd ?? "选择项目目录"}</span>
        </button>
        <div className="member-detail-actions">
          {agent.agentType !== "mock" && (
            <button
              className="secondary small"
              onClick={() => {
                closeDialog();
                void openDesktop(instanceId);
              }}
            >
              <ArrowUpRight size={14} /> 打开应用
            </button>
          )}
          <button
            className="secondary small"
            onClick={() => {
              closeDialog();
              showHistory(instanceId);
            }}
          >
            <History size={14} /> 会话记录
          </button>
        </div>
      </div>
      <footer className="modal-actions">
        <button
          className="text-button stop"
          disabled={busy || hasTask}
          onClick={() => {
            setBusy(true);
            void action("close", { instanceId })
              .then(closeDialog)
              .catch(() => {})
              .finally(() => setBusy(false));
          }}
        >
          <Unplug size={14} /> 移出协作池
        </button>
        {hasTask && <small>完成或停止相关任务后可以移出</small>}
      </footer>
    </Dialog>
  );
}

function DispatchDialog() {
  const { data, action, dispatchTarget } = useDeck();
  const workers = data.agents.filter((agent) => agent.hubRole === "worker");
  const [workerId, setWorkerId] = useState(dispatchTarget?.instanceId ?? workers[0]?.instanceId ?? "");
  const [sessionId, setSessionId] = useState(dispatchTarget?.sessionId ?? "");
  const [prompt, setPrompt] = useState("");
  const [edit, setEdit] = useState(
    data.sessions.find((entry) => entry.sessionId === sessionId)?.editEnabled ?? false,
  );
  const [sending, setSending] = useState(false);
  const worker = workers.find((agent) => agent.instanceId === workerId);
  const sessions = data.sessions.filter(
    (entry) => entry.instanceId === workerId && entry.status !== "unavailable",
  );
  const session = sessions.find((entry) => entry.sessionId === sessionId);
  const canSend = Boolean(
    worker && prompt.trim() && (!sessionId || (session && !["running", "syncing"].includes(session.status))),
  );
  return (
    <Dialog title="派任务">
      <form
        className="dispatch-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSend || sending) return;
          setSending(true);
          void action("send", {
            instance_id: workerId,
            prompt: prompt.trim(),
            target: sessionId
              ? { strategy: "resume_session", session_id: sessionId }
              : { strategy: "spawn_tab" },
            edit,
          })
            .then(() => {
              closeDialog();
              useDeck.setState({ centerOpen: true, centerTab: "activity" });
            })
            .catch(() => {})
            .finally(() => setSending(false));
        }}
      >
        <label className="form-field">
          <span>工作员</span>
          <select
            value={worker?.instanceId ?? ""}
            onChange={(event) => {
              setWorkerId(event.target.value);
              setSessionId("");
              setEdit(false);
            }}
          >
            {!worker && <option value="">选择 Worker</option>}
            {workers.map((agent) => (
              <option key={agent.instanceId} value={agent.instanceId}>
                {agent.displayName}
              </option>
            ))}
          </select>
        </label>
        <label className="form-field">
          <span>会话</span>
          <select
            value={sessionId}
            onChange={(event) => {
              const id = event.target.value;
              setSessionId(id);
              setEdit(sessions.find((entry) => entry.sessionId === id)?.editEnabled ?? false);
            }}
          >
            <option value="">新会话</option>
            {sessions.map((entry) => (
              <option
                key={entry.sessionId}
                value={entry.sessionId}
                disabled={["running", "syncing"].includes(entry.status)}
              >
                {entry.title}
                {entry.status === "running" ? " · 执行中" : entry.status === "syncing" ? " · 正在同步" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="form-field">
          <span>任务内容</span>
          <textarea
            rows={4}
            maxLength={100000}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="告诉 Worker 要做什么"
          />
        </label>
        <div className="dispatch-actions">
          <label>
            <input type="checkbox" checked={edit} onChange={(event) => setEdit(event.target.checked)} />{" "}
            申请写入
          </label>
          <button type="submit" className="primary" disabled={!canSend || sending}>
            {sending ? <Loader2 size={15} className="spin" /> : <Send size={15} />} 发送
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function Settings() {
  const { settings, data, bus, action, busFocusTarget } = useDeck();
  const focusedRow = useRef<HTMLElement>(null);
  useEffect(() => {
    focusedRow.current?.focus();
  }, [busFocusTarget]);
  const [busy, setBusy] = useState<NativeSetupTarget | null>(null);
  const change = (values: Partial<typeof settings>) => {
    void window.agentdeck.settings(values).catch((error) => useDeck.getState().setError(message(error)));
  };
  return (
    <Dialog title="设置">
      <label className="settings-row">
        外观
        <select
          aria-label="外观"
          value={settings.theme}
          onChange={(event) => change({ theme: event.target.value as typeof settings.theme })}
        >
          <option value="system">跟随系统</option>
          <option value="light">浅色</option>
          <option value="dark">深色</option>
        </select>
      </label>
      <h3 className="settings-title">
        <Workflow size={16} />
        协作总线管理
      </h3>
      <div className="bus-list">
        {nativeSetupTargets.map((target) => {
          const view = bus[target],
            agent = data.agents.find((agent) => agent.agentType === target);
          const binding = agent
            ? busStatus(agent, view)
            : { tone: "idle", label: view?.installed ? "已登记 · 实例已关闭" : "尚未登记" };
          const label =
            view?.conflict ||
            (binding.tone === "pending" ? (view?.runtime?.message ?? binding.label) : binding.label);
          const run = (command: "setup_install" | "setup_reload" | "setup_uninstall") => {
            setBusy(target);
            void action(command, {
              target,
              ...(command === "setup_install" ? { instanceId: agent?.instanceId } : {}),
            })
              .catch(() => {})
              .finally(() => setBusy(null));
          };
          return (
            <section
              className="bus-row"
              key={target}
              ref={target === busFocusTarget ? focusedRow : undefined}
              tabIndex={-1}
              aria-label={agentNames[target] + " 总线"}
            >
              <div className="bus-line">
                <i className="bus-dot" data-tone={binding.tone} />
                <strong>{agentNames[target]}</strong>
                <span>{label}</span>
              </div>
              {view?.backupDirectory && (
                <details>
                  <summary>配置与备份</summary>
                  {view.configPaths.map((path) => (
                    <code key={path}>{path}</code>
                  ))}
                  <code>{view.backupDirectory}</code>
                </details>
              )}
              <div className="bus-actions">
                {view?.installed && (
                  <button
                    className="text-button stop"
                    disabled={Boolean(busy || view.conflict)}
                    onClick={() => run("setup_uninstall")}
                  >
                    卸载并恢复
                  </button>
                )}
                {agent?.hubRole && agent.hubRole !== "off" && (
                  <button
                    className="secondary small"
                    disabled={Boolean(busy || view?.conflict)}
                    onClick={() =>
                      run(
                        view?.installed && view.instanceId === agent.instanceId
                          ? "setup_reload"
                          : "setup_install",
                      )
                    }
                  >
                    {busy === target
                      ? "处理中…"
                      : view?.installed && view.instanceId === agent.instanceId
                        ? "重连"
                        : "一键启用"}
                  </button>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </Dialog>
  );
}

export function Dialogs() {
  const { dialog, memberId } = useDeck();
  if (dialog === "open") return <OpenDesktop />;
  if (dialog === "settings") return <Settings />;
  if (dialog === "member" && memberId) return <MemberDetails key={memberId} instanceId={memberId} />;
  if (dialog === "dispatch") return <DispatchDialog />;
  return null;
}
