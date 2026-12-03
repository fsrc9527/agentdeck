import { HubError, type SnapshotInput, type SnapshotTurn } from "@agentdeck/protocol";
import type { Store } from "../db/store.js";

const characters = (text: string) => Array.from(text);
export function snapshot(store: Store, args: SnapshotInput) {
  const instance = store.instance(args.instance_id)!;
  const sessions = store.sessions(args.instance_id);
  const sessionId = args.session_id ?? instance.active_session_id;
  const session = sessions.find((entry) => entry.sessionId === sessionId);
  if (args.session_id && !session)
    throw new HubError("SESSION_NOT_FOUND", "The session does not belong to the selected Agent.");
  if (args.detail_level === "raw_step") {
    if (!args.step_id) throw new HubError("STEP_REQUIRED", "Provide step_id to read a complete tool step.");
    const page = store.stepPage(
      args.step_id,
      args.output_offset,
      args.max_chars,
      args.instance_id,
      sessionId ?? undefined,
      args.step_field,
    );
    if (!page || page.instanceId !== args.instance_id || (sessionId && page.sessionId !== sessionId))
      throw new HubError("STEP_NOT_FOUND", "The step does not belong to the selected session.");
    const next = args.output_offset + Buffer.byteLength(page.text);
    const more = next < page.total ? next : null;
    return {
      instance_id: args.instance_id,
      step: page.step,
      step_field: args.step_field,
      output: page.text,
      output_offset: args.output_offset,
      output_total_bytes: page.total,
      next_output_offset: more,
      truncated: args.output_offset > 0 || more !== null,
      rendered_markdown: page.text,
      has_more: more !== null,
    };
  }
  if (args.output_offset || args.step_field !== "output")
    throw new HubError(
      "RAW_STEP_TARGET_REQUIRED",
      "Select detail_level=raw_step before paging its output or error.",
    );
  if ((args.text_offset || args.step_offset) && (!args.turn_id || args.detail_level !== "turns"))
    throw new HubError(
      "TURN_PAGE_TARGET_REQUIRED",
      "Page turn text or tools with detail_level=turns and turn_id.",
    );
  if (args.turn_id && args.before_turn_index)
    throw new HubError("CONFLICTING_PAGE_TARGET", "Select a turn ID or a turn-index page, rather than both.");
  const overview = args.detail_level === "overview",
    count = args.turn_id ? 1 : args.last_n_turns;
  const textLimit = Math.max(1, Math.min(overview ? 60 : Infinity, Math.floor(args.max_chars / (2 * count))));
  const stepLimit = overview ? 0 : Math.min(30, Math.max(1, Math.floor(args.max_chars / (1600 * count))));
  const history = session
    ? store.snapshotPage(session.sessionId, {
        overview,
        before: args.before_turn_index,
        turnId: args.turn_id,
        textOffset: args.text_offset,
        textLimit,
        stepOffset: args.step_offset,
        stepLimit,
        limit: args.last_n_turns,
      })
    : [];
  if (args.turn_id && !history.length)
    throw new HubError("TURN_NOT_FOUND", "The turn does not belong to the selected session.");
  const turns: SnapshotTurn[] = history.map((turn) => {
    const nextText = args.text_offset + Buffer.byteLength(turn.text);
    const nextStep = args.step_offset + turn.toolSteps.length;
    return {
      ...turn,
      text_offset: args.text_offset,
      next_text_offset: !overview && nextText < turn.text_total_bytes ? nextText : null,
      next_step_offset: !overview && nextStep < turn.tool_step_count ? nextStep : null,
      truncated: args.text_offset > 0 || nextText < turn.text_total_bytes,
    };
  });
  const first = history[0]?.index,
    hasMore = Boolean(!args.turn_id && first && first > 1);
  const open = sessions.filter((session) => session.isTabOpen),
    sessionLimit = Math.min(20, Math.max(1, Math.floor(args.max_chars / 500)));
  const visible = overview ? open.slice(args.session_offset, args.session_offset + sessionLimit) : undefined;
  const markdown = [
    `# ${instance.display_name}${session ? ` · ${session.title}` : ""}`,
    ...turns.map(
      (turn) =>
        `\n## ${turn.index} · ${turn.role}${overview ? "" : ` [${turn.turnId}]`}\n\n${turn.text}` +
        (turn.toolSteps.length
          ? "\n\n" +
            turn.toolSteps
              .map((step) => `- ${step.toolName} ${step.target ?? ""} (${step.status}) [${step.stepId}]`)
              .join("\n")
          : "") +
        (turn.next_text_offset !== null && !overview
          ? `\nMore text: turn_id=${turn.turnId}, text_offset=${turn.next_text_offset}`
          : "") +
        (turn.next_step_offset !== null
          ? `\nMore tools: turn_id=${turn.turnId}, step_offset=${turn.next_step_offset}`
          : ""),
    ),
  ].join("\n");
  const current =
    overview && session
      ? {
          sessionId: session.sessionId,
          title: session.title,
          cwd: session.cwd,
          status: session.status,
          currentModel: session.currentModel,
          currentEffort: session.currentEffort,
          editEnabled: session.editEnabled,
        }
      : (session ?? null);
  const projectedTurns = overview
    ? turns.map((turn) => ({
        turnId: turn.turnId,
        index: turn.index,
        role: turn.role,
        status: turn.status,
        text: turn.text,
        toolSteps: [],
        tool_step_count: turn.tool_step_count,
        touchedFiles: turn.touchedFiles.slice(0, 5),
        touched_file_count: turn.touchedFiles.length,
        truncated: turn.truncated,
      }))
    : turns;
  return {
    instance_id: args.instance_id,
    session: current,
    sessions: visible?.map(({ sessionId, title, status, currentModel, currentEffort }) => ({
      sessionId,
      title,
      status,
      currentModel,
      currentEffort,
    })),
    open_session_count: overview ? open.length : undefined,
    next_session_offset:
      visible && args.session_offset + visible.length < open.length
        ? args.session_offset + visible.length
        : null,
    turns: projectedTurns,
    rendered_markdown: characters(markdown).slice(0, args.max_chars).join(""),
    has_more: hasMore,
    next_before_turn_index: hasMore ? first : null,
  };
}
