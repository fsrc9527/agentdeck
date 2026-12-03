import type { NormalizedToolStep, SessionMeta } from "@agentdeck/protocol";
import type { HistoryToolStep, HistoryTurn } from "../types.js";
import { stepFingerprint } from "@agentdeck/protocol/node";
import { randomUUID } from "node:crypto";

export interface NativeSession {
  externalSessionId: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  model?: string;
  effort?: string;
  status: string;
}
interface Group {
  user?: HistoryTurn;
  assistant?: HistoryTurn;
  messages: Map<string, string>;
  tools: Map<string, HistoryToolStep>;
}
type SavedTurn = Omit<HistoryTurn, "text" | "summary" | "toolSteps">;
export interface TranscriptState {
  version: 1;
  provider: string;
  externalId: string;
  revision: number;
  generation: string;
  currentKey: string;
  metadata?: NativeSession;
  groups: Array<
    [
      string,
      {
        user?: SavedTurn;
        assistant?: SavedTurn;
        messages: Array<[string, string]>;
        tools: HistoryToolStep[];
      },
    ]
  >;
}

export class Transcript {
  readonly turns: HistoryTurn[] = [];
  readonly groups = new Map<string, Group>();
  metadata: NativeSession | undefined;
  private revision = 0;
  private generation: string = randomUUID();
  private currentKey = "initial";
  constructor(
    readonly provider: string,
    readonly externalId: string,
  ) {}

  snapshot(): TranscriptState {
    const saved = (turn?: HistoryTurn): SavedTurn | undefined => {
      if (!turn) return;
      const { text, summary, toolSteps, ...rest } = turn;
      return { ...rest, touchedFiles: [...rest.touchedFiles] };
    };
    return {
      version: 1,
      provider: this.provider,
      externalId: this.externalId,
      revision: this.revision,
      generation: this.generation,
      currentKey: this.currentKey,
      metadata: this.metadata ? { ...this.metadata } : undefined,
      groups: [...this.groups].map(([key, group]) => [
        key,
        {
          user: saved(group.user),
          assistant: saved(group.assistant),
          messages: [...group.messages],
          tools: [...group.tools.values()].map((step) => ({ ...step })),
        },
      ]),
    };
  }
  restore(state: TranscriptState) {
    if (
      state.version !== 1 ||
      state.provider !== this.provider ||
      state.externalId !== this.externalId ||
      !Array.isArray(state.groups)
    )
      throw new Error("Incompatible native transcript checkpoint.");
    this.turns.length = 0;
    this.groups.clear();
    this.revision = state.revision;
    this.generation = state.generation;
    this.currentKey = state.currentKey;
    this.metadata = state.metadata ? { ...state.metadata } : undefined;
    for (const [key, item] of state.groups) {
      const group: Group = {
        messages: new Map(item.messages),
        tools: new Map(item.tools.map((step) => [step.stepId, { ...step }])),
      };
      for (const role of ["user", "assistant"] as const)
        if (item[role]) {
          const text = item.messages
            .filter(([id]) => id.startsWith(`${role}:`))
            .map(([, value]) => value)
            .join("\n\n");
          group[role] = {
            ...item[role],
            text,
            summary: text.slice(0, 200),
            toolSteps: role === "assistant" ? [...group.tools.values()] : [],
          };
          this.turns.push(group[role]);
        }
      this.groups.set(key, group);
    }
    this.turns.sort((a, b) => a.index - b.index);
  }

  begin(key: string) {
    this.currentKey = key;
  }
  private group() {
    let group = this.groups.get(this.currentKey);
    if (!group) {
      group = { messages: new Map(), tools: new Map() };
      this.groups.set(this.currentKey, group);
    }
    return group;
  }
  private ensure(role: "user" | "assistant", at: string) {
    const group = this.group();
    if (!group[role]) {
      group[role] = {
        turnId: `${this.provider}:${this.externalId}:${this.currentKey}:${role}`,
        sessionId: this.externalId,
        index: this.turns.length + 1,
        role,
        source: "external_sync",
        status: role === "user" ? "succeeded" : "running",
        summary: "",
        text: "",
        toolSteps: [],
        touchedFiles: [],
        startedAt: at,
        model: this.metadata?.model,
        effort: this.metadata?.effort,
        revision: this.changed(),
        externalTurnId: this.currentKey,
      };
      this.turns.push(group[role]);
      if (role === "assistant" && this.metadata) this.metadata.status = "running";
    }
    return group[role];
  }
  message(role: "user" | "assistant", id: string, text: string, at: string) {
    if (!text) return;
    const group = this.group(),
      key = `${role}:${id}`;
    if (group.messages.get(key) === text) return;
    group.messages.set(key, text);
    const turn = this.ensure(role, at);
    turn.text = [...group.messages.entries()]
      .filter(([key]) => key.startsWith(`${role}:`))
      .map(([, value]) => value)
      .join("\n\n");
    turn.summary = turn.text.slice(0, 200);
    turn.revision = this.changed();
    if (this.metadata) {
      this.metadata.updatedAt = at;
      this.metadata.status = turn.status === "running" ? "running" : this.metadata.status;
    }
  }
  tool(step: NormalizedToolStep, at: string, files: string[] = []) {
    const group = this.group(),
      turn = this.ensure("assistant", at);
    group.tools.set(step.stepId, { ...step, fingerprint: stepFingerprint(step) });
    turn.toolSteps = [...group.tools.values()];
    turn.touchedFiles = [...new Set([...turn.touchedFiles, ...files])];
    turn.revision = this.changed();
    if (this.metadata) this.metadata.updatedAt = at;
  }
  selection(model?: string, effort?: string) {
    if (this.metadata) {
      if (model) this.metadata.model = model;
      if (effort) this.metadata.effort = effort;
    }
    const turn = this.group().assistant;
    const selectedModel = model ?? this.metadata?.model,
      selectedEffort = effort ?? this.metadata?.effort;
    if (turn && (turn.model !== selectedModel || turn.effort !== selectedEffort)) {
      turn.model = selectedModel;
      turn.effort = selectedEffort;
      turn.revision = this.changed();
    }
  }
  finish(status: string, at: string) {
    const turn = this.group().assistant;
    const endedAt = status === "running" ? undefined : at;
    if (turn && (turn.status !== status || turn.endedAt !== endedAt)) {
      turn.status = status;
      turn.endedAt = endedAt;
      turn.revision = this.changed();
    }
    if (this.metadata) {
      this.metadata.status = status === "running" ? "running" : "idle";
      this.metadata.updatedAt = at;
    }
  }
  private changed() {
    return `${this.generation}:${++this.revision}`;
  }
}

export function historySession(instanceId: string, meta: NativeSession): SessionMeta {
  return {
    sessionId: meta.externalSessionId,
    instanceId,
    externalSessionId: meta.externalSessionId,
    title: meta.title,
    cwd: meta.cwd,
    origin: "external_sync",
    parentTaskId: null,
    isTabOpen: false,
    currentModel: meta.model ?? null,
    currentEffort: meta.effort ?? null,
    editEnabled: false,
    status: meta.status,
    summary: "",
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

export function toolKind(name: string): NormalizedToolStep["kind"] {
  if (/mcp[._/_]|mcp__/.test(name)) return "mcp";
  if (/patch|edit|write|replace|delete/i.test(name)) return "edit";
  if (/exec|command|shell|bash|terminal/i.test(name)) return "command";
  if (/search|grep|find|glob/i.test(name)) return "search";
  if (/read|view|list|open_file/i.test(name)) return "read";
  if (/browser/i.test(name)) return "browser";
  return "other";
}
