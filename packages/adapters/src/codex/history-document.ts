import { Transcript, toolKind, type TranscriptState } from "../history/transcript.js";
import type { NormalizedToolStep } from "@agentdeck/protocol";
import type { HistoryOutputRef } from "../types.js";

export interface CodexDocumentState {
  version: 1;
  sequence: number;
  currentGroup: string;
  calls: Array<[string, string, string]>;
  transcript: TranscriptState;
}

export class CodexHistoryDocument {
  readonly transcript: Transcript;
  private sequence = 0;
  private readonly calls = new Map<
    string,
    { step: NormalizedToolStep & { outputRef?: HistoryOutputRef }; group: string }
  >();
  private currentGroup = "initial";
  constructor(readonly externalId: string) {
    this.transcript = new Transcript("codex", externalId);
  }

  snapshot(): CodexDocumentState {
    return {
      version: 1,
      sequence: this.sequence,
      currentGroup: this.currentGroup,
      calls: [...this.calls]
        .filter(([id]) => typeof id === "string")
        .map(([id, call]) => [id, call.group, call.step.stepId]),
      transcript: this.transcript.snapshot(),
    };
  }
  restore(state: CodexDocumentState) {
    if (state.version !== 1 || !Array.isArray(state.calls))
      throw new Error("Incompatible Codex history checkpoint.");
    this.transcript.restore(state.transcript);
    this.sequence = state.sequence;
    this.currentGroup = state.currentGroup;
    this.calls.clear();
    for (const [id, group, stepId] of state.calls) {
      const step = this.transcript.groups.get(group)?.tools.get(stepId);
      if (step) this.calls.set(id, { group, step });
    }
  }

  accept(value: unknown, byteOffset: number) {
    const row = value as any;
    if (!row || typeof row !== "object" || !row.payload || typeof row.payload !== "object") return;
    const p = row.payload;
    const at =
      typeof row.timestamp === "string"
        ? row.timestamp
        : (this.transcript.metadata?.updatedAt ?? new Date(0).toISOString());
    if (row.type === "session_meta") {
      if (typeof p.id !== "string" || typeof p.cwd !== "string") return;
      // Fork rollouts begin with their parent's metadata, followed by inherited dialogue.
      this.transcript.metadata = {
        externalSessionId: this.externalId,
        cwd: p.cwd,
        title: this.externalId,
        createdAt: p.timestamp ?? at,
        updatedAt: at,
        status: "idle",
      };
      return;
    }
    if (!this.transcript.metadata) return;
    if (row.type === "turn_context") {
      if (p.turn_id) this.select(p.turn_id);
      if (p.cwd) this.transcript.metadata.cwd = p.cwd;
      this.transcript.selection(p.model, p.effort);
      return;
    }
    if (row.type === "event_msg") {
      if (p.type === "task_started") {
        this.select(p.turn_id ?? `turn-${++this.sequence}`);
        this.transcript.metadata.status = "running";
        this.transcript.metadata.updatedAt = at;
      }
      if (p.type === "thread_settings_applied") {
        const settings = p.thread_settings ?? {};
        if (settings.cwd) this.transcript.metadata.cwd = settings.cwd;
        this.transcript.selection(settings.model, settings.reasoning_effort);
      }
      if (p.type === "task_complete") {
        if (p.turn_id) this.select(p.turn_id);
        this.transcript.finish("succeeded", at);
      }
      if (p.type === "turn_aborted") {
        if (p.turn_id) this.select(p.turn_id);
        this.transcript.finish("cancelled", at);
      }
      return;
    }
    if (row.type !== "response_item") return;
    if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
      if (p.channel === "analysis" || p.phase === "analysis") return;
      const metadata = p.internal_chat_message_metadata_passthrough;
      if (metadata?.turn_id) this.select(metadata.turn_id);
      const text = (Array.isArray(p.content) ? p.content : [])
        .filter((part: any, index: number) => {
          if (!part || !["input_text", "output_text"].includes(part.type) || typeof part.text !== "string")
            return false;
          if (p.role !== "user" || !Array.isArray(metadata?.content_item_kinds)) return true;
          return (
            metadata.content_item_kinds[index]?.startsWith("user.") ||
            metadata.content_item_metadata?.[index]?.provenance?.type === "user"
          );
        })
        .map((part: any) => part.text)
        .join("\n\n");
      this.transcript.message(p.role, p.id ?? `row-${byteOffset}`, text, at);
      return;
    }
    if (["function_call", "custom_tool_call"].includes(p.type)) {
      const name = typeof p.name === "string" ? p.name : "tool";
      let args: any = {};
      if (p.type === "function_call") {
        try {
          args = JSON.parse(p.arguments);
        } catch {}
      }
      const input = p.type === "custom_tool_call" && typeof p.input === "string" ? p.input : "";
      const files = input
        ? [...input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1]!)
        : [];
      const target = args.cmd ?? args.command ?? args.path ?? args.file_path ?? files[0];
      const step: NormalizedToolStep = {
        stepId: `${this.externalId}:${p.call_id ?? p.id ?? byteOffset}`,
        toolName: name,
        kind: toolKind(name),
        target: typeof target === "string" ? target : undefined,
        status: "running",
      };
      this.calls.set(p.call_id ?? p.id, { step, group: this.currentGroup });
      this.transcript.tool(step, at, step.kind === "edit" ? files : []);
      return;
    }
    if (["function_call_output", "custom_tool_call_output"].includes(p.type)) {
      const call = this.calls.get(p.call_id);
      if (!call) return;
      this.select(call.group);
      const output = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
      let result: any;
      try {
        result = JSON.parse(output);
      } catch {}
      const exitCode = result?.metadata?.exit_code ?? result?.exit_code ?? result?.exitCode;
      const error =
        Boolean(result?.isError || result?.is_error || (typeof exitCode === "number" && exitCode !== 0)) ||
        /(?:Process exited with code:?\s*[1-9]|Exit code:\s*[1-9]|^Error:)/m.test(output);
      const { outputRef, ...previous } = call.step;
      call.step = { ...previous, status: error ? "error" : "ok", outputFull: output };
      this.transcript.tool(call.step, at);
      return;
    }
  }
  private select(key: string) {
    this.currentGroup = key;
    this.transcript.begin(key);
  }
}
