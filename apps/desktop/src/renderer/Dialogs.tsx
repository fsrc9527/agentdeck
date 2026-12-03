import { useEffect, useRef, useState, type ReactNode } from "react";
import { FolderOpen, Loader2, RefreshCw, Workflow, X } from "lucide-react";
import { nativeSetupTargets, type NativeSetupTarget } from "@agentdeck/protocol";
import type { DesktopInstallation } from "../preload/types.js";
import type { NativeWindow } from "@agentdeck/win-dock/types";
import { DesktopIcon } from "./DesktopIcon.js";
import { IconButton } from "./Shell.js";
import { agentNames, busStatus, chooseDirectory, message, useDeck } from "./store.js";

const close = () => useDeck.setState({ dialog: null, pickerAgent: null, busFocusTarget: null });

function Dialog({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div
      className="modal-backdrop"
      onPointerDown={(event) => {
        if (event.currentTarget === event.target) close();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-heading">
          <h2>{title}</h2>
          <IconButton title="关闭对话框" onClick={close}>
            <X size={17} />
          </IconButton>
        </header>
        {children}
      </section>
    </div>
  );
}
function OpenDesktop() {
  const { data, action, setSelected } = useDeck();
  const [apps, setApps] = useState<DesktopInstallation[]>([]);
  const [detecting, setDetecting] = useState(true),
    [busy, setBusy] = useState(false),
    [cwd, setCwd] = useState("");
  useEffect(() => {
    let alive = true;
    void window.agentdeck
      .installations()
      .then((value) => {
        if (alive) setApps(value);
      })
      .catch((error) => {
        if (alive) useDeck.getState().setError(message(error));
      })
      .finally(() => {
        if (alive) setDetecting(false);
      });
    return () => {
      alive = false;
    };
  }, []);
  return (
    <Dialog title="打开 Desktop">
      <div className="directory-choice">
        <button
          className="text-button"
          title={cwd || "默认沿用最近目录或用户主目录"}
          onClick={() => {
            void chooseDirectory()
              .then((path) => {
                if (path) setCwd(path);
              })
              .catch((error) => useDeck.getState().setError(message(error)));
          }}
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
      {detecting ? (
        <p className="loading">
          <Loader2 size={15} className="spin" />
          正在检测 Desktop…
        </p>
      ) : (
        <div className="desktop-options">
          {apps.map((app) => (
            <button
              key={app.agentType}
              className="desktop-option"
              data-agent={app.agentType}
              disabled={busy || !app.installed}
              onClick={() => {
                const active = data.agents.find((agent) => agent.agentType === app.agentType);
                if (active) {
                  close();
                  setSelected(active.instanceId);
                  return;
                }
                const previous = data.recentInstances.find((agent) => agent.agentType === app.agentType);
                setBusy(true);
                void action("open", {
                  agentType: app.agentType,
                  displayName: app.name,
                  instanceId: previous?.instanceId,
                  cwd: cwd || undefined,
                })
                  .then((agent) => {
                    close();
                    setSelected(agent.instanceId);
                  })
                  .catch(() => {})
                  .finally(() => setBusy(false));
              }}
            >
              <DesktopIcon agentType={app.agentType} size={34} icon={app.icon} />
              <span>
                <strong>{app.name}</strong>
                <small>{app.installed ? "打开" : "未检测到安装"}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </Dialog>
  );
}
function WindowPicker({ instanceId }: { instanceId: string }) {
  const { windows, windowAction, data } = useDeck();
  const [available, setAvailable] = useState<NativeWindow[]>([]),
    [all, setAll] = useState(false),
    [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const agent = data.agents.find((agent) => agent.instanceId === instanceId);
  useEffect(() => {
    let active = true;
    setBusy(true);
    void window.agentdeck
      .nativeWindows({ action: "list", instanceId, all })
      .then((result) => {
        if (active) setAvailable(result.windows ?? []);
      })
      .catch((error) => {
        if (active) useDeck.getState().setError(message(error));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [instanceId, all, revision]);
  return (
    <Dialog title="选择官方窗口">
      <div className="picker-controls">
        <label>
          <input type="checkbox" checked={all} onChange={(event) => setAll(event.target.checked)} />
          显示其他应用窗口
        </label>
        <IconButton title="刷新窗口列表" onClick={() => setRevision(revision + 1)}>
          <RefreshCw size={16} />
        </IconButton>
      </div>
      <div className="window-options">
        {available.map((candidate) => (
          <button
            key={candidate.id}
            className="window-option"
            disabled={busy}
            onClick={() => {
              const { id, processId, startedAt, executable } = candidate;
              const mode = windows.bindings.find((binding) => binding.instanceId === instanceId)?.preference;
              void windowAction({
                action: "attach",
                instanceId,
                window: { id, processId, startedAt, executable },
                mode,
                allowOther: all,
              }).then(() => {
                if (!useDeck.getState().error) close();
              });
            }}
          >
            <strong>{candidate.title}</strong>
            <small>{candidate.executable.split(/[\\/]/).at(-1)}</small>
          </button>
        ))}
      </div>
      {!available.length && (
        <p className="empty-state">
          {busy ? "正在查找窗口…" : "未找到 " + (agent?.displayName ?? "Desktop") + " 的可用窗口"}
        </p>
      )}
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
      <label className="settings-row">
        自动启动 Desktop
        <input
          type="checkbox"
          checked={settings.autoLaunchDesktop}
          onChange={(event) => change({ autoLaunchDesktop: event.target.checked })}
        />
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
  const { dialog, pickerAgent } = useDeck();
  if (dialog === "open") return <OpenDesktop />;
  if (dialog === "settings") return <Settings />;
  if (dialog === "picker" && pickerAgent) return <WindowPicker key={pickerAgent} instanceId={pickerAgent} />;
  return null;
}
