import type { NormalizedToolStep } from "@agentdeck/protocol";
import type { AdapterTurnEvent } from "../types.js";

export function acpEventRecorder(runId: string, emit: (event: AdapterTurnEvent) => void) {
  let answer = "";
  const steps = new Map<string, NormalizedToolStep>();
  const files = new Set<string>();
  return {
    get answer() {
      return answer;
    },
    files,
    receive(wrapper: any) {
      if (wrapper?._meta?.["opencode/child-session"]) return;
      const event = wrapper?.update;
      if (!event) return;
      if (event.sessionUpdate === "agent_message_chunk" && event.content?.type === "text") {
        answer += event.content.text;
        emit({ type: "text", text: event.content.text });
      }
      if (!["tool_call", "tool_call_update"].includes(event.sessionUpdate)) return;
      const stepId = `${runId}:${event.toolCallId}`;
      const previous = steps.get(stepId);
      const output = event.content
        ?.map((item: any) => item.content?.text ?? item.text ?? "")
        .filter(Boolean)
        .join("\n");
      const kind = ["read", "search", "edit", "command", "browser", "mcp"].includes(event.kind)
        ? event.kind
        : (previous?.kind ?? "other");
      const status =
        event.status === "completed"
          ? "ok"
          : event.status === "failed"
            ? "error"
            : event.status === "in_progress" || event.status === "pending"
              ? "running"
              : (previous?.status ?? "running");
      const step: NormalizedToolStep = {
        stepId,
        toolName: event.title ?? previous?.toolName ?? "Tool",
        kind,
        target: event.locations?.[0]?.path ?? previous?.target,
        status,
        outputFull: output || previous?.outputFull,
      };
      steps.set(stepId, step);
      emit({ type: "tool", step });
      if (kind === "edit" && event.locations?.length) {
        const paths = event.locations
          .map((location: any) => location.path)
          .filter((path: unknown) => typeof path === "string");
        for (const path of paths) files.add(path);
        emit({ type: "files", paths });
      }
    },
  };
}
