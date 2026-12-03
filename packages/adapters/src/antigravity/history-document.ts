import { fileURLToPath } from "node:url";
import type { NormalizedToolStep } from "@agentdeck/protocol";
import { Transcript, type NativeSession } from "../history/transcript.js";
import { nativeToolStep, touchedFile, turnFailure, type NativeStep } from "./events.js";

interface Binding {
  key: string;
  cwd?: string;
  tool?: NormalizedToolStep;
  file?: string;
  error?: string;
}
export interface NativeModelSelection {
  model: string;
  effort?: string;
}

/** Only public transcript rows and an allowlist of native execution metadata enter this projection. */
export class AntigravityHistoryDocument {
  readonly transcript: Transcript;
  readonly bindings = new Map<number, Binding>();
  bindingCount = 0;
  private lastBindingKey?: string;
  private currentKey: string | undefined;
  private lastAt: string;
  private failure: "failed" | "cancelled" | undefined;
  private readonly executions = new Map<string, string>();
  constructor(
    readonly externalId: string,
    metadata: NativeSession,
    private readonly models: Map<string, NativeModelSelection>,
  ) {
    this.transcript = new Transcript("antigravity", externalId);
    this.transcript.metadata = { ...metadata };
    this.lastAt = metadata.updatedAt;
  }

  bind(steps: NativeStep[], offset: number) {
    let previousKey = this.bindings.get(offset)?.key ?? this.lastBindingKey;
    for (let position = 0; position < steps.length; position++) {
      const step = steps[position]!,
        index = offset + position;
      const execution = step.metadata?.executionId;
      const user = step.userInput;
      // Native background continuations start another execution without adding a user message.
      const key = user
        ? user.clientMessageId || execution || `native-${index}`
        : (this.executions.get(execution) ?? previousKey);
      if (typeof key !== "string") continue;
      previousKey = key;
      if (typeof execution === "string") this.executions.set(execution, key);
      const uri = user?.userConfig?.dynamicWorkspaceUris?.find(
        (uri: unknown) => typeof uri === "string" && uri.startsWith("file:"),
      );
      let cwd: string | undefined;
      if (uri) {
        try {
          cwd = fileURLToPath(uri);
        } catch {}
      }
      this.bindings.set(index, {
        key,
        cwd,
        tool: nativeToolStep(step, `${this.externalId}:native`, index),
        file: touchedFile(step),
        error: turnFailure(step),
      });
    }
    this.bindingCount = Math.max(this.bindingCount, offset + steps.length);
    this.lastBindingKey = previousKey;
  }

  accept(value: unknown): boolean {
    const row = value as any;
    if (
      !row ||
      !Number.isSafeInteger(row.step_index) ||
      row.step_index < 0 ||
      typeof row.created_at !== "string"
    )
      return true;
    if (!["USER_INPUT", "PLANNER_RESPONSE", "GENERIC"].includes(row.type)) return true;
    const binding = this.bindings.get(row.step_index);
    if (!binding) return false;
    const at = row.created_at;
    if (row.type === "USER_INPUT") {
      if (this.currentKey && this.currentKey !== binding.key)
        this.transcript.finish(this.failure ?? "succeeded", this.lastAt);
      this.currentKey = binding.key;
      this.failure = undefined;
      this.transcript.begin(binding.key);
      if (binding.cwd) this.transcript.metadata!.cwd = binding.cwd;
      const content = typeof row.content === "string" ? row.content : "";
      const start = content.indexOf("<USER_REQUEST>"),
        end = content.lastIndexOf("</USER_REQUEST>");
      // The surrounding native metadata is runtime setup, not the user's message.
      const text =
        start >= 0 && end >= start ? content.slice(start + "<USER_REQUEST>".length, end).trim() : content;
      this.transcript.message("user", `native-${row.step_index}`, text, at);
    } else {
      this.currentKey = binding.key;
      this.transcript.begin(binding.key);
      if (row.type === "PLANNER_RESPONSE") {
        if (typeof row.model === "string") {
          const selection: NativeModelSelection = this.models.get(row.model) ?? { model: row.model };
          this.transcript.selection(selection.model, selection.effort);
        }
        if (typeof row.content === "string")
          this.transcript.message("assistant", `native-${row.step_index}`, row.content, at);
      } else if (binding.tool) {
        this.transcript.tool(binding.tool, at, binding.file ? [binding.file] : []);
      }
      if ((!binding.tool && /ERROR|FAILED/.test(row.status ?? "")) || binding.error) this.failure = "failed";
      if (/CANCEL|ABORT/.test(row.status ?? "")) this.failure = "cancelled";
    }
    this.lastAt = at;
    return true;
  }

  settle(metadata: NativeSession) {
    const current = this.transcript.metadata!;
    // Native userConfig is the most recent workspace; project metadata can lag behind it.
    current.title = metadata.title;
    current.createdAt = metadata.createdAt;
    current.updatedAt = [current.updatedAt, metadata.updatedAt, this.lastAt].sort().at(-1)!;
    if (!current.cwd) current.cwd = metadata.cwd;
    if (this.currentKey) {
      this.transcript.begin(this.currentKey);
      this.transcript.finish(
        metadata.status === "running" ? "running" : (this.failure ?? "succeeded"),
        current.updatedAt,
      );
    }
    current.status = metadata.status;
  }

  artifact(path: string, text: string | undefined, at: string) {
    this.transcript.begin(`artifact:${path}`);
    const name = path.split(/[\\/]/).at(-1)!;
    this.transcript.message(
      "assistant",
      "artifact",
      text === undefined ? `Artifact removed · ${name}` : `Artifact · ${name}`,
      at,
    );
    this.transcript.tool(
      {
        stepId: `${this.externalId}:artifact:${path}`,
        toolName: "Artifact",
        kind: "read",
        target: path,
        status: text === undefined ? "cancelled" : "ok",
        outputFull: text ?? "",
        error: text === undefined ? "The native artifact was removed." : undefined,
      },
      at,
    );
    this.transcript.finish("succeeded", at);
    if (this.currentKey) this.transcript.begin(this.currentKey);
  }
}

export function historyModels(catalog: {
  models?: Record<string, unknown>;
  groupedModels?: Record<string, { supportedThinkingLevels?: Array<{ thinkingSuffix: string }> }>;
}) {
  const result = new Map<string, NativeModelSelection>();
  for (const name of Object.keys(catalog.models ?? {})) result.set(name, { model: name });
  for (const [model, group] of Object.entries(catalog.groupedModels ?? {}))
    for (const level of group.supportedThinkingLevels ?? []) {
      const name = `${model}-${level.thinkingSuffix}`;
      if (result.has(name)) result.set(name, { model, effort: level.thinkingSuffix });
    }
  return result;
}
