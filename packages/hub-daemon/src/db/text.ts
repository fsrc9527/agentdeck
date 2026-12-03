import { HubError } from "@agentdeck/protocol";

/** Cursors address UTF-8 bytes; each result ends at a complete code point. */
export function textChunk(bytes: Uint8Array | null, maxChars: number) {
  if (!bytes?.length) return "";
  if (bytes.length && (bytes[0]! & 0xc0) === 0x80)
    throw new HubError("INVALID_TEXT_CURSOR", "Use the byte offset returned by the previous page.");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  // stream=true leaves a trailing partial code point unconsumed. The returned
  // cursor advances only by encoded text actually emitted to the caller.
  return Array.from(decoder.decode(bytes, { stream: true }))
    .slice(0, maxChars)
    .join("");
}
