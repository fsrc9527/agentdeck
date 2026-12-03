import type { NormalizedToolStep } from "@agentdeck/protocol";
import { Transcript, toolKind } from "../history/transcript.js";

/** CLI messages are a parent-linked graph. Tool-result user records never start a human turn. */
export class ClaudeHistoryDocument {
  readonly transcript: Transcript;
  private currentKey?: string;
  private title?: string;
  private selected?: { model?: string; effort?: string };
  private readonly parents = new Map<string, string>();
  private readonly calls = new Map<string, { key: string; step: NormalizedToolStep }>();
  constructor(
    readonly externalId: string,
    private readonly provider = "claude-code",
  ) {
    this.transcript = new Transcript(provider, externalId);
  }

  accept(value: unknown, byteOffset: number) {
    const row = value as any;
    if (!row || typeof row !== "object" || row.isSidechain || row.parent_tool_use_id) return;
    if (this.provider === "qoder-cn" && row.type === "runtime-config") {
      this.selected = {
        model: typeof row.model === "string" ? row.model : undefined,
        effort: typeof row.reasoningEffort === "string" ? row.reasoningEffort : undefined,
      };
      if (this.transcript.metadata) this.transcript.selection(this.selected.model, this.selected.effort);
      return;
    }
    if (row.type === "custom-title" && typeof row.customTitle === "string") {
      this.title = row.customTitle;
      if (this.transcript.metadata) this.transcript.metadata.title = row.customTitle;
      return;
    }
    const at =
      typeof row.timestamp === "string"
        ? row.timestamp
        : (this.transcript.metadata?.updatedAt ?? new Date(0).toISOString());
    if (typeof row.cwd === "string" && !this.transcript.metadata)
      this.transcript.metadata = {
        externalSessionId: this.externalId,
        cwd: row.cwd,
        title: this.title ?? this.externalId,
        createdAt: at,
        updatedAt: at,
        status: "idle",
        ...this.selected,
      };
    const metadata = this.transcript.metadata;
    if (!metadata) return;
    let key = typeof row.parentUuid === "string" ? this.parents.get(row.parentUuid) : this.currentKey;
    const content = row.message?.content;
    const blocks =
      typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    const text = blocks
      .filter((block: any) => block?.type === "text" && typeof block.text === "string")
      .map((block: any) => block.text)
      .join("\n\n");
    const hasResult = blocks.some((block: any) => block?.type === "tool_result");
    const interrupted =
      row.type === "user" && /^\[Request interrupted by user(?: for tool use)?\]$/.test(text.trim());
    const human =
      row.type === "user" &&
      !hasResult &&
      !row.isMeta &&
      !row.isSynthetic &&
      !row.isCompactSummary &&
      !interrupted &&
      text.length > 0;
    if (human) {
      const humanKey: string = typeof row.uuid === "string" ? row.uuid : `native-row-${byteOffset}`;
      key = humanKey;
      if (
        this.currentKey &&
        this.currentKey !== key &&
        this.transcript.groups.get(this.currentKey)?.assistant?.status === "running"
      ) {
        this.transcript.begin(this.currentKey);
        this.transcript.finish("cancelled", metadata.updatedAt);
      }
      this.currentKey = humanKey;
      this.transcript.begin(humanKey);
      if (typeof row.cwd === "string") metadata.cwd = row.cwd;
      if (metadata.title === this.externalId) metadata.title = this.title ?? text.slice(0, 70);
      this.transcript.message("user", row.uuid ?? `row-${byteOffset}`, text, at);
      metadata.status = "running";
    }
    key ??= this.currentKey;
    if (typeof row.uuid === "string" && key) this.parents.set(row.uuid, key);
    if (!key || row.isMeta || row.isSynthetic || row.isCompactSummary) return;
    this.transcript.begin(key);
    if (interrupted) {
      this.transcript.finish("cancelled", at);
      return;
    }
    if (row.type === "system" && row.subtype === "turn_duration") {
      this.transcript.finish("succeeded", at);
      return;
    }
    if (row.type !== "assistant" && row.type !== "user") return;
    if (row.type === "assistant") {
      if (typeof row.message?.model === "string" && row.message.model !== "<synthetic>")
        this.transcript.selection(row.message.model);
      if (text) this.transcript.message("assistant", row.uuid ?? `row-${byteOffset}`, text, at);
    }
    for (const block of blocks) {
      if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        const input = block.input ?? {},
          target = input.file_path ?? input.path ?? input.command ?? input.pattern;
        const step: NormalizedToolStep = {
          stepId: `${this.externalId}:${block.id}`,
          toolName: block.name,
          kind: toolKind(block.name),
          target: typeof target === "string" ? target : undefined,
          status: "running",
        };
        this.calls.set(block.id, { key, step });
        this.transcript.tool(step, at);
      }
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
        const call = this.calls.get(block.tool_use_id);
        if (!call) continue;
        this.transcript.begin(call.key);
        call.step = {
          ...call.step,
          status: block.is_error ? "error" : "ok",
          outputFull: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? ""),
        };
        const files =
          !block.is_error && call.step.kind === "edit" && call.step.target ? [call.step.target] : [];
        this.transcript.tool(call.step, at, files);
      }
    }
    this.transcript.begin(key);
    if (
      row.type === "assistant" &&
      ["end_turn", "stop_sequence"].includes(row.message?.stop_reason) &&
      !blocks.some((block: any) => block?.type === "tool_use")
    )
      this.transcript.finish("succeeded", at);
  }
}
