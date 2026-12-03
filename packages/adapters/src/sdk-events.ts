import type { NormalizedToolStep } from "@agentdeck/protocol";
import type { AdapterTurnEvent } from "./types.js";

export function sdkEventRecorder(runId: string, emit: (event: AdapterTurnEvent) => void) {
  const steps = new Map<string, NormalizedToolStep>();
  const touchedFiles = new Set<string>();
  let textStreamed = false;
  return {
    touchedFiles,
    receive(event: any) {
      if (event.isReplay) return;
      if (
        event.type === "stream_event" &&
        !event.parent_tool_use_id &&
        event.event?.type === "content_block_delta" &&
        event.event.delta?.type === "text_delta"
      ) {
        emit({ type: "text", text: event.event.delta.text });
        textStreamed = true;
      }
      if (!["assistant", "user"].includes(event.type) || !Array.isArray(event.message?.content)) return;
      for (const block of event.message.content) {
        if (block.type === "text" && event.type === "assistant" && !event.parent_tool_use_id && !textStreamed)
          emit({ type: "text", text: block.text });
        if (block.type === "tool_use") {
          const stepId = `${runId}:${block.id}`;
          const target = block.input?.file_path ?? block.input?.path ?? block.input?.pattern;
          const kind = ["Read", "List"].includes(block.name)
            ? "read"
            : ["Grep", "Glob"].includes(block.name)
              ? "search"
              : ["Edit", "Write"].includes(block.name)
                ? "edit"
                : block.name.startsWith("mcp__")
                  ? "mcp"
                  : "other";
          const step: NormalizedToolStep = {
            stepId,
            toolName: block.name,
            kind,
            target: typeof target === "string" ? target : undefined,
            status: "running",
          };
          steps.set(stepId, step);
          emit({ type: "tool", step });
          if (kind === "edit" && typeof target === "string") touchedFiles.add(target);
        }
        if (block.type === "tool_result") {
          const stepId = `${runId}:${block.tool_use_id}`;
          const previous = steps.get(stepId);
          if (!previous) continue;
          const step: NormalizedToolStep = {
            ...previous,
            status: block.is_error ? "error" : "ok",
            outputFull: typeof block.content === "string" ? block.content : JSON.stringify(block.content),
          };
          steps.set(stepId, step);
          emit({ type: "tool", step });
        }
      }
      if (event.type === "assistant") textStreamed = false;
    },
  };
}
