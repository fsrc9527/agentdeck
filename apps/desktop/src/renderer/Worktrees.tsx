import { useEffect, useState } from "react";
import { Check, FileDiff, GitBranch, GitMerge, Loader2, RefreshCw, Trash2, X } from "lucide-react";
import type { ReviewContent, ReviewSide, ReviewView, WorktreeChanges } from "@agentdeck/protocol";
import { IconButton } from "./Shell.js";
import { activeStatuses, message, useDeck } from "./store.js";

export function WorktreePanel() {
  const { data, action } = useDeck();
  const [removing, setRemoving] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const worktrees = data.worktrees.filter((record) => record.status !== "removed");
  const labels = {
    planned: "待创建",
    preparing: "正在创建",
    ready: "隔离副本",
    error: "需要检查",
    removed: "已释放",
  };
  return (
    <div className="worktree-panel">
      <p className="worktree-note">每个隔离会话使用独立副本。完成后先审阅，再合并到原项目。</p>
      {worktrees.map((record) => {
        const session = data.sessions.find((session) => session.sessionId === record.sessionId);
        const running = data.tasks.some(
          (task) => task.target_session_id === record.sessionId && activeStatuses.has(task.status),
        );
        return (
          <article className="worktree-card" key={record.id}>
            <div>
              <GitBranch size={15} />
              <strong>{session?.title ?? "隔离会话"}</strong>
              <span>{labels[record.status]}</span>
            </div>
            <small>{data.agents.find((agent) => agent.instanceId === record.instanceId)?.displayName}</small>
            <p title={record.sourceCwd}>{record.sourceCwd}</p>
            {record.error && <p className="inline-error">{record.error}</p>}
            {removing === record.id ? (
              <div className="worktree-remove-confirm">
                <p>释放此副本会丢弃其中未合并的改动。原项目和对话记录会保留。</p>
                <button className="secondary small" disabled={busy} onClick={() => setRemoving(null)}>
                  取消
                </button>
                <button
                  className="secondary small stop"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    void action("worktree_remove", { worktreeId: record.id })
                      .then(() => setRemoving(null))
                      .catch(() => {})
                      .finally(() => setBusy(false));
                  }}
                >
                  确认释放
                </button>
              </div>
            ) : (
              <footer>
                <button
                  className="secondary small"
                  disabled={record.status !== "ready"}
                  onClick={() => useDeck.setState({ reviewWorktreeId: record.id })}
                >
                  <FileDiff size={13} />
                  {running ? "实时改动" : "审阅改动"}
                </button>
                <IconButton title="释放隔离副本" disabled={running} onClick={() => setRemoving(record.id)}>
                  <Trash2 size={13} />
                </IconButton>
              </footer>
            )}
          </article>
        );
      })}
      {!worktrees.length && <p className="empty-state">暂无隔离改动。</p>}
    </div>
  );
}

export function WorktreeReviewDialog() {
  const { reviewWorktreeId, data } = useDeck();
  const record = data.worktrees.find((record) => record.id === reviewWorktreeId);
  if (!record) return null;
  const tasks = data.tasks.filter((task) => task.target_session_id === record.sessionId);
  return tasks.some((task) => activeStatuses.has(task.status)) ? (
    <LiveDiffPanel key={record.id} worktreeId={record.id} />
  ) : (
    <ReviewPanel
      key={record.id}
      worktreeId={record.id}
      initialReviewId={record.lastReviewId}
      lastTaskAt={
        tasks
          .map((task) => task.created_at)
          .sort()
          .at(-1) ?? ""
      }
    />
  );
}
function LiveDiffPanel({ worktreeId }: { worktreeId: string }) {
  const [view, setView] = useState<WorktreeChanges | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const value = await window.agentdeck.action("worktree_changes", { worktreeId });
        if (active) {
          setView(value);
          setError("");
        }
      } catch (error) {
        if (active) setError(message(error));
      } finally {
        if (active)
          timer = setTimeout(() => {
            void poll();
          }, 2500);
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [worktreeId]);
  return (
    <div className="modal-backdrop">
      <section className="modal worktree-review" role="dialog" aria-modal="true" aria-label="实时隔离改动">
        <div className="modal-heading">
          <div>
            <h2>
              <FileDiff size={20} />
              实时隔离改动
            </h2>
            <p>运行中自动更新，任务完成后进入合并审阅。</p>
          </div>
          <IconButton title="关闭改动审阅" onClick={() => useDeck.setState({ reviewWorktreeId: null })}>
            <X size={18} />
          </IconButton>
        </div>
        <div className="review-toolbar">
          <span>
            <Loader2 size={13} className="spin" />
            Agent 正在执行
          </span>
          <small>
            {view
              ? `${view.files.length} 个文件 · ${new Date(view.capturedAt).toLocaleTimeString()}`
              : "正在读取改动…"}
          </small>
        </div>
        {error && <p className="inline-error">{error}</p>}
        <div className="review-body">
          <nav aria-label="实时改动文件">
            {view?.files.map((file) => (
              <div className="live-file" key={file.path}>
                <span>{file.status}</span>
                <span title={file.path}>{file.path}</span>
              </div>
            ))}
          </nav>
          <DiffCode diff={view?.diff ?? ""} truncated={view?.diffTruncated ?? false} />
        </div>
        <footer className="modal-actions">
          <p>实时 Diff 仅查看隔离副本，不会写入原项目。</p>
        </footer>
      </section>
    </div>
  );
}
function DiffCode({ diff, truncated }: { diff: string; truncated: boolean }) {
  return (
    <div className="review-code">
      <pre>
        {diff.split("\n").map((line, index) => (
          <span
            className={
              line.startsWith("+")
                ? "added"
                : line.startsWith("-")
                  ? "deleted"
                  : line.startsWith("@@")
                    ? "hunk"
                    : ""
            }
            key={index}
          >
            {line}
            {"\n"}
          </span>
        ))}
      </pre>
      {truncated && (
        <p className="worktree-note">总览已截断。任务完成后可逐项选择文件查看内容或二进制信息。</p>
      )}
    </div>
  );
}
function ReviewPanel({
  worktreeId,
  initialReviewId,
  lastTaskAt,
}: {
  worktreeId: string;
  initialReviewId: string | null;
  lastTaskAt: string;
}) {
  const { action } = useDeck();
  const [review, setReview] = useState<ReviewView | null>(null),
    [busy, setBusy] = useState(true),
    [error, setError] = useState("");
  const [path, setPath] = useState(""),
    [side, setSide] = useState<ReviewSide | "diff">("diff"),
    [content, setContent] = useState<ReviewContent | null>(null);
  const [loadingContent, setLoadingContent] = useState(false),
    [editing, setEditing] = useState(false),
    [text, setText] = useState("");
  useEffect(() => {
    let active = true;
    void window.agentdeck
      .action(
        initialReviewId ? "worktree_view" : "worktree_preview",
        initialReviewId ? { reviewId: initialReviewId } : { worktreeId },
      )
      .then(async (value) => {
        if (active && initialReviewId && value.createdAt < lastTaskAt)
          value = await window.agentdeck.action("worktree_preview", { worktreeId });
        if (active) {
          setReview(value);
          setPath(value.files[0]?.path ?? "");
        }
      })
      .catch((error) => {
        if (active) setError(message(error));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [worktreeId]);
  useEffect(() => {
    setEditing(false);
    setContent(null);
    if (!review || !path || side === "diff") return;
    let active = true;
    setLoadingContent(true);
    void window.agentdeck
      .action("worktree_content", { reviewId: review.id, path, side })
      .then((value) => {
        if (active) {
          setContent(value);
          setText(value.text);
        }
      })
      .catch((error) => {
        if (active) setError(message(error));
      })
      .finally(() => {
        if (active) setLoadingContent(false);
      });
    return () => {
      active = false;
    };
  }, [review?.id, review?.revision, path, side]);
  const run = async (name: string, input: unknown) => {
    setBusy(true);
    setError("");
    try {
      const value = (await action(name, input)) as ReviewView;
      setReview(value);
      if (!value.files.some((file) => file.path === path)) setPath(value.files[0]?.path ?? "");
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  };
  const conflict = review?.conflicts.find((conflict) => conflict.path === path),
    unresolved = review?.conflicts.filter((conflict) => !conflict.resolved).length ?? 0;
  const canResolve = review && ["conflicts", "ready"].includes(review.status) && conflict;
  const resolveFile = (choice: "source" | "agent" | "delete" | "text" | "result") => {
    if (review)
      void run("worktree_resolve", {
        reviewId: review.id,
        revision: review.revision,
        path,
        choice,
        ...(choice === "text" ? { text } : {}),
      });
  };
  const labels: Record<string, string> = {
    conflicts: `${unresolved} 个冲突待处理`,
    ready: "可以合并",
    applying: "正在合并",
    applied: "已合并到原项目",
    interrupted: "上次合并已中断，请检查并刷新预览",
    superseded: "预览已更新",
  };
  return (
    <div className="modal-backdrop">
      <section
        className="modal worktree-review"
        role="dialog"
        aria-modal="true"
        aria-labelledby="worktree-review-title"
      >
        <div className="modal-heading">
          <div>
            <h2 id="worktree-review-title">
              <FileDiff size={20} />
              审阅隔离改动
            </h2>
            <p title={review?.worktree.sourceRoot}>{review?.worktree.sourceRoot ?? "正在读取项目…"}</p>
          </div>
          <IconButton
            title="关闭改动审阅"
            disabled={busy}
            onClick={() => useDeck.setState({ reviewWorktreeId: null })}
          >
            <X size={18} />
          </IconButton>
        </div>
        <div className="review-toolbar">
          <span role="status">
            {busy ? (
              <>
                <Loader2 size={13} className="spin" />
                正在处理…
              </>
            ) : review ? (
              labels[review.status]
            ) : (
              "尚无预览"
            )}
          </span>
          <button
            className="secondary small"
            disabled={busy}
            onClick={() => {
              void run("worktree_preview", { worktreeId });
            }}
          >
            <RefreshCw size={13} />
            刷新预览
          </button>
        </div>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        <div className="review-body">
          <nav aria-label="改动文件">
            {review?.files.map((file) => (
              <button
                key={file.path}
                className={path === file.path ? "active" : ""}
                onClick={() => {
                  setPath(file.path);
                  setSide("result");
                }}
                title={file.path}
              >
                <span className={file.conflict && !file.resolved ? "conflict" : ""}>
                  {file.conflict ? (file.resolved ? "✓" : "!") : file.status}
                </span>
                <span>{file.path}</span>
              </button>
            ))}
            {review?.files.length === 0 && <p>没有待合并的文件</p>}
          </nav>
          <div className="review-detail">
            <div className="review-sides">
              {[
                { id: "diff", label: "全部 Diff" },
                { id: "base", label: "起始版本" },
                { id: "source", label: "原项目" },
                { id: "agent", label: "Agent 副本" },
                { id: "result", label: "合并结果" },
              ].map((item) => (
                <button
                  key={item.id}
                  className={side === item.id ? "active" : ""}
                  disabled={item.id !== "diff" && !path}
                  onClick={() => setSide(item.id as typeof side)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {side !== "diff" && (
              <div className="review-file-heading">
                <code>{path}</code>
                {content && (
                  <small>
                    {content.absent ? "此版本不存在该文件" : `${content.size.toLocaleString()} 字节`}
                    {content.redacted ? " · 已隐藏凭据，使用版本选择可保留原值" : ""}
                  </small>
                )}
              </div>
            )}
            {side === "diff" ? (
              <DiffCode diff={review?.diff ?? ""} truncated={review?.diffTruncated ?? false} />
            ) : loadingContent ? (
              <div className="review-loading">
                <Loader2 size={19} className="spin" />
                正在读取文件…
              </div>
            ) : editing ? (
              <textarea
                className="review-editor"
                aria-label="手动合并内容"
                value={text}
                onChange={(event) => setText(event.target.value)}
                spellCheck={false}
              />
            ) : (
              <div className="review-code">
                <pre>
                  {content?.binary
                    ? content.truncated
                      ? "文件较大，请在本地查看。可选择保留原项目或采用 Agent 版本。"
                      : "二进制文件或特殊 Git 对象。可选择保留原项目或采用 Agent 版本。"
                    : content?.text}
                </pre>
              </div>
            )}
            {canResolve && (
              <div className="conflict-actions">
                <p>
                  {conflict.resolved ? (
                    <>
                      <Check size={13} />
                      已选择此文件的合并结果
                    </>
                  ) : (
                    "此文件需要你选择合并结果"
                  )}
                </p>
                <div>
                  <button className="secondary small" disabled={busy} onClick={() => resolveFile("source")}>
                    保留原项目
                  </button>
                  <button className="secondary small" disabled={busy} onClick={() => resolveFile("agent")}>
                    采用 Agent
                  </button>
                  <button className="secondary small" disabled={busy} onClick={() => resolveFile("delete")}>
                    删除该文件
                  </button>
                  {side === "result" && content?.editable && !editing && (
                    <button className="secondary small" disabled={busy} onClick={() => setEditing(true)}>
                      手动编辑
                    </button>
                  )}
                  {editing && (
                    <button className="primary small" disabled={busy} onClick={() => resolveFile("text")}>
                      保存手动结果
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
        {review && review.messages.length > 0 && (
          <details className="review-messages">
            <summary>Git 合并说明</summary>
            <pre>{review.messages.join("\n")}</pre>
          </details>
        )}
        <footer className="modal-actions">
          <p>写入原项目的工作区，保留暂存区；不自动提交。</p>
          <button
            className="primary"
            disabled={busy || review?.status !== "ready" || !!unresolved || editing}
            onClick={() => {
              if (review) void run("worktree_merge", { reviewId: review.id, revision: review.revision });
            }}
          >
            <GitMerge size={15} />
            合并到原项目
          </button>
        </footer>
      </section>
    </div>
  );
}
