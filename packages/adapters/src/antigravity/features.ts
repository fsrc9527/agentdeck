import { pathToFileURL } from "node:url";
import type { AntigravityClient } from "./client.js";

export interface NativeSlashCommand {
  info: { name: string; type: "SLASH_COMMAND_TYPE_SYSTEM"; modelFacingText?: string; [key: string]: unknown };
  description?: string;
}

/** Send the engine-advertised context item instead of synthesizing goal instructions. */
export async function nativeSlashCommands(
  client: AntigravityClient,
  cwd: string,
  nativeModel: string,
  signal: AbortSignal,
  cascadeId?: string,
): Promise<NativeSlashCommand[]> {
  const response = await client.request(
    "language-server",
    "GetSlashCommands",
    {
      workspaceUris: [pathToFileURL(cwd).href],
      ...(cascadeId ? { cascadeId } : {}),
      cascadeConfig: { plannerConfig: { requestedModel: { model: nativeModel } } },
    },
    signal,
  );
  return (response.commands ?? []).filter(
    (command: any) =>
      ["goal", "plan"].includes(command.info?.name) && command.info?.type === "SLASH_COMMAND_TYPE_SYSTEM",
  );
}

export function nativeCommandItems(command: NativeSlashCommand, prompt: string) {
  return [{ item: { slashCommand: { info: command.info } } }, { text: prompt }];
}
