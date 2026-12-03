import { memo, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, ChevronRight, FileCode2, Loader2, Terminal } from "lucide-react";
import type { NormalizedToolStep, SnapshotTurn } from "@agentdeck/protocol";
import { desktopIconContent } from "../preload/desktop-icon.js";
import { agentNames, message } from "./store.js";

function preservePages(previous: SnapshotTurn, incoming: SnapshotTurn): SnapshotTurn {
  return {
    ...incoming,
    ...(previous.text_revision === incoming.text_revision
      ? {
          text: previous.text,
          text_offset: previous.text_offset,
          next_text_offset: previous.next_text_offset,
          truncated: previous.truncated,
        }
      : {}),
    ...(previous.tools_revision === incoming.tools_revision
      ? { toolSteps: previous.toolSteps, next_step_offset: previous.next_step_offset }
      : {}),
  };
}
export const ConversationTurn = memo(
  function ConversationTurn({
    turn,
    instanceId,
    agentType,
  }: {
    turn: SnapshotTurn;
    instanceId: string;
    agentType: string;
  }) {
    const [view, setView] = useState(turn),
      [loading, setLoading] = useState(false),
      [error, setError] = useState("");
    const latest = useRef(turn);
    latest.current = turn;
    useEffect(() => {
      setView((previous) => incomingTurn(previous, turn));
    }, [turn]);
    const load = async (kind: "text" | "tools") => {
      if (loading) return;
      setLoading(true);
      setError("");
      const target = view;
      try {
        const request = (offsets: { text_offset?: number; step_offset?: number }) =>
          window.agentdeck
            .action("snapshot", {
              instance_id: instanceId,
              session_id: turn.sessionId,
              detail_level: "turns",
              turn_id: turn.turnId,
              max_chars: 40000,
              ...offsets,
            })
            .then((result) => result.turns[0] as SnapshotTurn);
        let page = await request(
          kind === "text"
            ? { text_offset: target.next_text_offset ?? 0 }
            : { step_offset: target.next_step_offset ?? 0 },
        );
        if (
          (kind === "text" && page.text_revision !== target.text_revision) ||
          (kind === "tools" && page.tools_revision !== target.tools_revision)
        )
          page = await request({});
        if (page.revision < latest.current.revision) return;
        setView((previous) => {
          if (page.revision < previous.revision) return previous;
          const stable = preservePages(previous, page);
          if (kind === "text" && page.text_revision === target.text_revision)
            return {
              ...stable,
              text_offset: 0,
              text: target.text + page.text,
              next_text_offset: page.next_text_offset,
              truncated: page.next_text_offset !== null,
            };
          if (kind === "tools" && page.tools_revision === target.tools_revision)
            return {
              ...stable,
              toolSteps: [
                ...new Map(
                  [...target.toolSteps, ...page.toolSteps].map((step) => [step.stepId, step]),
                ).values(),
              ],
              next_step_offset: page.next_step_offset,
            };
          return page;
        });
      } catch (error) {
        setError(message(error));
      } finally {
        setLoading(false);
      }
    };
    return (
      <article className={`turn ${view.role}`} data-turn-id={view.turnId}>
        <div className="turn-heading">
          <span className={`turn-avatar ${view.role}`}>
            {view.role === "user" ? "你" : desktopIconContent(agentType, undefined).mark}
          </span>
          <strong>
            {view.role === "user"
              ? view.source === "hub_dispatch"
                ? "协作派发"
                : "你"
              : agentNames[agentType]}
          </strong>
          {view.model && (
            <span>
              {view.model.split("/").at(-1)}
              {view.effort ? ` · ${view.effort}` : ""}
            </span>
          )}
        </div>
        {view.toolSteps.length > 0 && (
          <div className="tool-steps">
            {view.toolSteps.map((step) => (
              <ToolStep key={step.stepId} step={step} instanceId={instanceId} sessionId={view.sessionId} />
            ))}
          </div>
        )}
        {view.next_step_offset !== null && (
          <button
            className="text-button turn-page"
            disabled={loading}
            onClick={() => {
              void load("tools");
            }}
          >
            加载更多工具步骤（{view.toolSteps.length} / {view.tool_step_count}）
          </button>
        )}
        <div className="turn-body">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{view.text}</ReactMarkdown>
          {view.status === "running" && !view.text && (
            <span className="thinking">
              <Loader2 size={14} />
              正在处理…
            </span>
          )}
        </div>
        {view.next_text_offset !== null && (
          <button
            className="text-button turn-page"
            disabled={loading}
            onClick={() => {
              void load("text");
            }}
          >
            {loading ? "正在读取…" : "加载后续正文"}
          </button>
        )}
        {error && <p className="inline-error">{error}</p>}
        {view.status === "cancelled" && <span className="turn-note">本轮已停止</span>}
      </article>
    );
  },
  (previous, incoming) =>
    previous.instanceId === incoming.instanceId &&
    previous.agentType === incoming.agentType &&
    previous.turn.turnId === incoming.turn.turnId &&
    previous.turn.revision === incoming.turn.revision &&
    previous.turn.index === incoming.turn.index,
);
function incomingTurn(previous: SnapshotTurn, incoming: SnapshotTurn) {
  return incoming.revision < previous.revision ? previous : preservePages(previous, incoming);
}

function ToolStep({
  step,
  instanceId,
  sessionId,
}: {
  step: NormalizedToolStep;
  instanceId: string;
  sessionId: string;
}) {
  const [full, setFull] = useState<string | null>(null),
    [next, setNext] = useState<number | null>(null),
    [loading, setLoading] = useState(false),
    [error, setError] = useState("");
  const [field, setField] = useState<"output" | "error">("output");
  const details = useRef<HTMLDetailsElement>(null),
    generation = useRef(0),
    loadedRevision = useRef<string | undefined>(undefined);
  const load = async (offset = 0) => {
    const request = ++generation.current;
    setLoading(true);
    setError("");
    try {
      const read = (offset: number) =>
        window.agentdeck.action("snapshot", {
          instance_id: instanceId,
          session_id: sessionId,
          detail_level: "raw_step",
          step_id: step.stepId,
          step_field: field,
          output_offset: offset,
          max_chars: 40000,
        });
      let page = await read(offset);
      if (offset && page.step.revision !== loadedRevision.current) {
        offset = 0;
        page = await read(0);
      }
      if (request !== generation.current) return;
      loadedRevision.current = page.step.revision;
      setFull((previous) => (offset ? (previous ?? "") + page.output : page.output));
      setNext(page.next_output_offset);
    } catch (error) {
      if (request === generation.current) setError(message(error));
    } finally {
      if (request === generation.current) setLoading(false);
    }
  };
  useEffect(() => {
    generation.current++;
    setFull(null);
    setNext(null);
    setError("");
    setLoading(false);
    if (details.current?.open) void load();
    return () => {
      generation.current++;
    };
  }, [step.stepId, step.revision, field]);
  return (
    <details
      ref={details}
      className="tool-step"
      onToggle={(event) => {
        if (event.currentTarget.open && full === null && !loading) void load();
      }}
    >
      <summary>
        <ChevronRight size={12} />
        {step.kind === "command" ? <Terminal size={13} /> : <FileCode2 size={13} />}
        <strong>{step.toolName}</strong>
        <span title={step.target}>{step.target}</span>
        {step.status === "running" ? (
          <Loader2 size={12} className="spin" />
        ) : step.status === "ok" ? (
          <Check size={12} />
        ) : (
          <span>{step.status}</span>
        )}
      </summary>
      {step.error && (
        <div className="tool-output-switch">
          <button className={field === "output" ? "active" : ""} onClick={() => setField("output")}>
            输出
          </button>
          <button className={field === "error" ? "active" : ""} onClick={() => setField("error")}>
            错误详情
          </button>
        </div>
      )}
      <pre>{full ?? (field === "error" ? step.error : step.outputPreview) ?? "读取中…"}</pre>
      {next !== null && (
        <button
          className="text-button tool-output-page"
          disabled={loading}
          onClick={() => {
            void load(next);
          }}
        >
          {loading ? "正在读取…" : "加载后续输出"}
        </button>
      )}
      {error && <p className="inline-error">{error}</p>}
    </details>
  );
}
