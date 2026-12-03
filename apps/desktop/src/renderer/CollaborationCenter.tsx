import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  Crown,
  FileDiff,
  FolderOpen,
  History,
  Layers3,
  MessageSquare,
  Search,
  Square,
  X,
} from "lucide-react";
import { isNativeSetupTarget, type DispatchTask, type SnapshotTurn } from "@agentdeck/protocol";
import { ConversationTurn } from "./ConversationTurn.js";
import { DesktopIcon } from "./DesktopIcon.js";
import { IconButton } from "./Shell.js";
import { WorktreePanel } from "./Worktrees.js";
import { activeStatuses, busStatus, message, useDeck } from "./store.js";

const labels: Record<DispatchTask["status"], string> = {
  queued: "排队中",
  waiting_approval: "待审批",
  running: "进行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已停止",
  timed_out: "超时",
  disconnected: "已断开",
};

function Task({ task }: { task: DispatchTask }) {
  const { data, action, showHistory, setSelected } = useDeck();
  const agent = data.agents.find((agent) => agent.instanceId === task.target_instance_id);
  const caller = data.agents.find((agent) => agent.instanceId === task.caller_instance_id);
  const [clock, setClock] = useState(Date.now()),
    [busy, setBusy] = useState(false);
  const active = activeStatuses.has(task.status);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const run = (name: string, input: unknown) => {
    setBusy(true);
    void action(name, input)
      .catch(() => {})
      .finally(() => setBusy(false));
  };
  const elapsed = Math.max(0, Math.floor((clock - Date.parse(task.started_at ?? task.created_at)) / 1000));
  return (
    <article className="task-card" data-task-id={task.task_id}>
      <header>
        <strong>{agent?.displayName}</strong>
        <span data-status={task.status}>{labels[task.status]}</span>
      </header>
      <p className="task-prompt" title={task.prompt}>
        {task.prompt}
      </p>
      <div className="task-model">
        {caller?.displayName ?? "人工"} → {task.resolved_model ?? "默认模型"}
        {task.resolved_effort && " · " + task.resolved_effort}
      </div>
      {task.status === "waiting_approval" && (
        <>
          <p className="approval-path" title={task.source_cwd}>
            <FolderOpen size={13} />
            {task.source_cwd}
          </p>
          {task.isolation === "git_worktree" && <p className="worktree-note">在 Git 隔离副本中执行。</p>}
          <div className="task-buttons">
            <button
              className="primary small"
              disabled={busy}
              onClick={() => run("approve", { taskId: task.task_id, decision: "once" })}
            >
              <Check size={13} />
              批准本次
            </button>
            <button
              className="secondary small"
              disabled={busy}
              onClick={() => run("approve", { taskId: task.task_id, decision: "session" })}
            >
              批准会话
            </button>
            <button
              className="text-button stop"
              disabled={busy}
              onClick={() => run("approve", { taskId: task.task_id, decision: "deny" })}
            >
              拒绝
            </button>
          </div>
        </>
      )}
      {task.status === "running" && (
        <div className="task-step">
          <span title={task.latest_step?.target}>
            {task.latest_step?.toolName ?? "等待响应"}
            {task.latest_step?.target && " · " + task.latest_step.target}
          </span>
          <time>{elapsed}s</time>
        </div>
      )}
      {task.error && <p className="inline-error">{task.error}</p>}
      <footer className="task-buttons">
        <button
          className="text-button"
          onClick={() => showHistory(task.target_instance_id, task.target_session_id)}
        >
          <History size={13} />
          查看只读结果
        </button>
        <button
          className="text-button"
          onClick={() => {
            useDeck.setState({ centerOpen: false });
            setSelected(task.target_instance_id);
          }}
        >
          <ArrowUpRight size={13} />
          切到 Desktop
        </button>
        {active && task.status !== "waiting_approval" && (
          <button
            className="text-button stop"
            disabled={busy}
            onClick={() => run("cancel", { taskId: task.task_id })}
          >
            <Square size={10} />
            停止
          </button>
        )}
      </footer>
    </article>
  );
}
function Activity() {
  const { data, bus, action, newApprovalId } = useDeck();
  const approvals = data.tasks.filter((task) => task.status === "waiting_approval");
  const active = data.tasks.filter((task) => task.status === "queued" || task.status === "running");
  const recent = data.tasks.filter((task) => !activeStatuses.has(task.status)).slice(0, 12);
  const master = data.agents.find((agent) => agent.hubRole === "master");
  const team = master ? [master, ...data.agents.filter((agent) => agent !== master)] : data.agents;
  const approvalList = useRef<HTMLElement>(null);
  useEffect(() => {
    if (newApprovalId && approvals.some((task) => task.task_id === newApprovalId))
      approvalList.current?.scrollIntoView({ block: "nearest" });
  }, [newApprovalId]);
  return (
    <>
      {team.length > 0 && (
        <section className="center-group">
          <h3>当前团队</h3>
          <ul className="team-list">
            {team.map((agent) => {
              const status = busStatus(
                agent,
                isNativeSetupTarget(agent.agentType) ? bus[agent.agentType] : undefined,
              );
              return (
                <li key={agent.instanceId} className={master && agent !== master ? "team-member" : undefined}>
                  <DesktopIcon agentType={agent.agentType} size={18} />
                  <span className="team-name">{agent.displayName}</span>
                  <i className="bus-dot" data-tone={status.tone} title={status.label} />
                  {agent === master && (
                    <>
                      <Crown size={13} className="gold" />
                      <small>Master</small>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {approvals.length > 0 && (
        <section className="center-group" ref={approvalList} aria-label="待审批任务">
          <h3>
            待审批 <b className="approval-badge">{approvals.length}</b>
          </h3>
          {approvals.map((task) => (
            <Task key={task.task_id} task={task} />
          ))}
        </section>
      )}
      {active.length > 0 && (
        <section className="center-group" aria-label="进行中任务">
          <div className="group-heading">
            <h3>进行中</h3>
            <button
              className="text-button stop"
              onClick={() => {
                void Promise.allSettled(active.map((task) => action("cancel", { taskId: task.task_id })));
              }}
            >
              全部停止
            </button>
          </div>
          {active.map((task) => (
            <Task key={task.task_id} task={task} />
          ))}
        </section>
      )}
      {recent.length > 0 && (
        <section className="center-group">
          <h3>最近完成</h3>
          {recent.map((task) => (
            <Task key={task.task_id} task={task} />
          ))}
        </section>
      )}
      {!data.tasks.length && <p className="empty-state">暂无协作任务。</p>}
    </>
  );
}

function Board() {
  const { data, action } = useDeck();
  const [title, setTitle] = useState(""),
    [content, setContent] = useState(""),
    [busy, setBusy] = useState(false);
  return (
    <>
      <form
        className="board-form"
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          void action("board", {
            channel: "team",
            key: crypto.randomUUID(),
            title: title.trim(),
            content: content.trim(),
          })
            .then(() => {
              setTitle("");
              setContent("");
            })
            .catch(() => {})
            .finally(() => setBusy(false));
        }}
      >
        <input
          aria-label="黑板标题"
          placeholder="标题"
          maxLength={120}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <textarea
          aria-label="黑板内容"
          placeholder="写下团队约定或结论"
          maxLength={20000}
          value={content}
          onChange={(event) => setContent(event.target.value)}
        />
        <button type="submit" className="primary small" disabled={busy || !title.trim() || !content.trim()}>
          发布到黑板
        </button>
      </form>
      {data.board.map((entry) => (
        <article key={entry.id} className="board-note">
          <header>
            <strong>{entry.title}</strong>
            <small>
              {entry.author_instance_id === "human"
                ? "我（人工）"
                : data.agents.find((agent) => agent.instanceId === entry.author_instance_id)?.displayName}
            </small>
          </header>
          <p>{entry.content}</p>
        </article>
      ))}
      {!data.board.length && <p className="empty-state">黑板还没有记录。</p>}
    </>
  );
}

function Records() {
  const { data, selectedAgent, historyTarget } = useDeck();
  const instanceId = historyTarget?.instanceId ?? selectedAgent;
  const agent = data.agents.find((agent) => agent.instanceId === instanceId);
  const [query, setQuery] = useState(""),
    [hits, setHits] = useState<Set<string>>(new Set());
  const sessions = data.sessions.filter(
    (session) => session.instanceId === agent?.instanceId && session.status !== "unavailable",
  );
  const session = sessions.find((item) => item.sessionId === historyTarget?.sessionId);
  const search = query.trim().toLowerCase();
  useEffect(() => {
    let alive = true;
    setHits(new Set());
    if (!search || !agent) return;
    const timer = setTimeout(() => {
      void window.agentdeck
        .action("search", { instance_ids: [agent.instanceId], query: search, limit: 40 })
        .then((result) => {
          if (alive)
            setHits(
              new Set(
                result.hits.flatMap((hit: { session_id: string | null }) =>
                  hit.session_id ? [hit.session_id] : [],
                ),
              ),
            );
        })
        .catch((error) => {
          if (alive) useDeck.getState().setError(message(error));
        });
    }, 220);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [agent?.instanceId, search]);
  const filtered = sessions.filter(
    (item) =>
      !search || (item.title + " " + item.summary).toLowerCase().includes(search) || hits.has(item.sessionId),
  );
  return (
    <>
      <div className="history-filters">
        <select
          aria-label="筛选 Desktop"
          value={agent?.instanceId ?? ""}
          onChange={(event) => {
            setQuery("");
            useDeck.getState().showHistory(event.target.value);
          }}
        >
          {!agent && <option value="">选择 Desktop</option>}
          {data.agents.map((agent) => (
            <option value={agent.instanceId} key={agent.instanceId}>
              {agent.displayName}
            </option>
          ))}
        </select>
        <label>
          <Search size={14} />
          <input
            aria-label="搜索会话"
            placeholder="搜索会话"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      {session && agent ? (
        <Transcript
          key={session.sessionId}
          instanceId={agent.instanceId}
          sessionId={session.sessionId}
          agentType={agent.agentType}
          title={session.title}
          sequence={data.sequence}
        />
      ) : (
        <div className="history-list">
          {filtered.map((item) => (
            <button
              key={item.sessionId}
              onClick={() => useDeck.getState().showHistory(item.instanceId, item.sessionId)}
            >
              <strong>{item.title}</strong>
              <small>
                {new Date(item.updatedAt).toLocaleString()} {item.currentModel && " · " + item.currentModel}
              </small>
            </button>
          ))}
          {!filtered.length && (
            <p className="empty-state">
              {agent?.historySync?.error ??
                (agent?.historySync?.state === "syncing" ? "正在同步会话…" : "暂无会话记录。")}
            </p>
          )}
        </div>
      )}
    </>
  );
}
function Transcript({
  instanceId,
  sessionId,
  agentType,
  title,
  sequence,
}: {
  instanceId: string;
  sessionId: string;
  agentType: string;
  title: string;
  sequence: number;
}) {
  const [turns, setTurns] = useState<SnapshotTurn[]>([]),
    [before, setBefore] = useState<number | null>(null);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const older = useRef(false);
  const load = (cursor?: number) =>
    window.agentdeck.action("snapshot", {
      instance_id: instanceId,
      session_id: sessionId,
      detail_level: "turns",
      last_n_turns: 12,
      max_chars: 40000,
      ...(cursor ? { before_turn_index: cursor } : {}),
    });
  const merge = (page: SnapshotTurn[]) =>
    setTurns((previous) => {
      const entries = new Map(previous.map((turn) => [turn.turnId, turn]));
      for (const turn of page)
        if ((entries.get(turn.turnId)?.revision ?? -1) <= turn.revision) entries.set(turn.turnId, turn);
      return [...entries.values()].sort((a, b) => a.index - b.index);
    });
  useEffect(() => {
    let active = true;
    void load()
      .then((page) => {
        if (!active) return;
        if (older.current) merge(page.turns);
        else {
          setTurns(page.turns);
          setBefore(page.next_before_turn_index);
        }
        setError("");
      })
      .catch((error) => {
        if (active) setError(message(error));
      });
    return () => {
      active = false;
    };
  }, [instanceId, sessionId, sequence]);
  return (
    <div className="read-only-transcript">
      <div className="record-heading">
        <button className="text-button" onClick={() => useDeck.getState().showHistory(instanceId)}>
          返回列表
        </button>
        <strong title={title}>{title}</strong>
      </div>
      {before !== null && (
        <button
          className="text-button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            older.current = true;
            void load(before)
              .then((page) => {
                merge(page.turns);
                setBefore(page.next_before_turn_index);
              })
              .catch((error) => setError(message(error)))
              .finally(() => setBusy(false));
          }}
        >
          加载更早的对话
        </button>
      )}
      {turns.map((turn) => (
        <ConversationTurn key={turn.turnId} turn={turn} instanceId={instanceId} agentType={agentType} />
      ))}
      {error && <p className="inline-error">{error}</p>}
      {!turns.length && !error && <p className="empty-state">暂无可显示的公开消息。</p>}
    </div>
  );
}

const tabs = [
  { id: "activity", label: "活动", icon: Layers3 },
  { id: "board", label: "共享黑板", icon: MessageSquare },
  { id: "changes", label: "改动", icon: FileDiff },
  { id: "history", label: "会话记录", icon: History },
] as const;

export function CollaborationCenter() {
  const { centerOpen, centerTab } = useDeck();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!centerOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as HTMLElement;
      if (
        target.closest(".modal-backdrop, .center-capsule, .desktop-menu, .menu-backdrop") ||
        panel.current?.contains(target)
      )
        return;
      useDeck.setState({ centerOpen: false });
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [centerOpen]);
  if (!centerOpen) return null;
  const close = () => useDeck.setState({ centerOpen: false });
  return (
    <section
      id="collaboration-center"
      className="collaboration-center"
      role="region"
      aria-label="协作中心"
      ref={panel}
    >
      <header className="center-heading">
        <Layers3 size={16} />
        <strong>协作中心</strong>
        <IconButton title="收起协作中心" onClick={close}>
          <X size={16} />
        </IconButton>
      </header>
      <div className="center-tabs" role="tablist" aria-label="协作内容">
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            type="button"
            key={id}
            role="tab"
            aria-selected={centerTab === id}
            onClick={() => useDeck.setState({ centerTab: id })}
          >
            <Icon size={14} />
            {label}
          </button>
        ))}
      </div>
      <div className="center-body" role="tabpanel" key={centerTab}>
        {centerTab === "activity" ? (
          <Activity />
        ) : centerTab === "board" ? (
          <Board />
        ) : centerTab === "changes" ? (
          <WorktreePanel />
        ) : (
          <Records />
        )}
      </div>
    </section>
  );
}
