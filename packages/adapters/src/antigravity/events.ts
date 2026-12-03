import { fileURLToPath } from "node:url";
import type { NormalizedToolStep } from "@agentdeck/protocol";
import { toolKind } from "../history/transcript.js";

export interface NativeStep {
  type?: string;
  status?: string;
  [key: string]: any;
}
const stepKeys = [
  "viewFile",
  "listDirectory",
  "grepSearch",
  "find",
  "codeSearch",
  "viewCodeItem",
  "viewFileOutline",
  "readUrlContent",
  "searchWeb",
  "mcpTool",
  "codeAction",
  "writeToFile",
  "runCommand",
  "commandStatus",
  "notifyUser",
  "taskBoundary",
  "invokeSubagent",
  "workspaceApi",
  "editNotebook",
];
const editKeys = new Set(["codeAction", "writeToFile", "editNotebook"]);
function toolArguments(step: NativeStep): Record<string, unknown> {
  try {
    const value = JSON.parse(step.metadata?.toolCall?.argumentsJson ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function publicStepText(step: NativeStep): string {
  return (
    step.plannerResponse?.modifiedResponse ||
    step.plannerResponse?.response ||
    step.notifyUser?.notificationContent ||
    ""
  );
}

export function stepError(step: NativeStep): string | undefined {
  const details = step.errorMessage?.error ?? step.error;
  return details?.userErrorMessage || details?.shortError || details?.modelErrorMessage;
}

/** Tool failures remain visible but may be corrected by a later native step. */
export function turnFailure(step: NativeStep): string | undefined {
  const message = stepError(step);
  if (
    !message ||
    stepKeys.some((key) => step[key]) ||
    (step.generic && typeof step.metadata?.toolCall?.name === "string")
  )
    return;
  return message;
}

export function nativeToolStep(
  step: NativeStep,
  runId: string,
  index: number,
): NormalizedToolStep | undefined {
  const key =
    stepKeys.find((name) => step[name]) ??
    (step.generic && typeof step.metadata?.toolCall?.name === "string" ? "generic" : undefined);
  if (!key) return;
  const detail = step[key];
  const toolName =
    key === "mcpTool"
      ? `${detail.serverName}/${detail.toolCall?.name ?? "tool"}`
      : (step.metadata?.toolCall?.name ?? key);
  const args = toolArguments(step);
  const target =
    detail.targetFileUri ??
    detail.absolutePath ??
    detail.directoryPath ??
    detail.searchPath ??
    detail.commandLine ??
    detail.actionSpec?.absolutePath ??
    args.Path ??
    args.CommandLine ??
    args.SearchPath;
  const status =
    step.status?.includes("ERROR") || stepError(step)
      ? "error"
      : step.status?.includes("CANCEL")
        ? "cancelled"
        : /RUNNING|PENDING|GENERATING/.test(step.status ?? "")
          ? "running"
          : "ok";
  // Never copy planner metadata, private reasoning or the per-turn MCP configuration into tool output.
  return {
    stepId: `${runId}:${index}`,
    toolName,
    kind:
      key === "generic"
        ? toolKind(toolName)
        : key === "mcpTool"
          ? "mcp"
          : editKeys.has(key)
            ? "edit"
            : key === "runCommand"
              ? "command"
              : /search|find|grep/i.test(key)
                ? "search"
                : /view|read|list/i.test(key)
                  ? "read"
                  : "other",
    target: typeof target === "string" ? target : undefined,
    status,
    outputFull:
      key === "mcpTool"
        ? detail.resultString
        : key === "generic"
          ? typeof detail.result === "string"
            ? detail.result
            : JSON.stringify(detail.result ?? "")
          : JSON.stringify(detail),
    error: stepError(step),
  };
}

export function touchedFile(step: NativeStep): string | undefined {
  if (stepError(step) || step.status !== "CORTEX_STEP_STATUS_DONE" || (!step.codeAction && !step.writeToFile))
    return;
  const uri =
    step.writeToFile?.targetFileUri ??
    step.codeAction?.actionSpec?.fileUri ??
    step.codeAction?.actionSpec?.absolutePath ??
    toolArguments(step).Path;
  if (typeof uri !== "string") return;
  return uri.startsWith("file:") ? fileURLToPath(uri) : uri;
}
