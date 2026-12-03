import { isScalar, isSeq, parseDocument, stringify } from "yaml";
import { HubError } from "@agentdeck/protocol";

export interface DshMcpEntry {
  id: "agentdeck-mcp";
  name: "@deepseek-ai/dsh-mcp-client";
  config: {
    serverName: "agent_hub";
    transport: "stdio";
    command: string;
    args: string[];
    env: Record<string, string>;
  };
}

function patchDocument(text: string) {
  const doc = parseDocument(text);
  const empty =
    doc.contents === null || (isScalar(doc.contents) && doc.contents.value === null && !doc.contents.source);
  if (doc.errors.length || (!empty && !isSeq(doc.contents))) {
    throw new HubError("SETUP_CONFIG_INVALID", "DSH 桌面配置需要是 YAML 补丁列表。");
  }
  return doc;
}

export function dshEntry(text: string) {
  const entries: unknown = patchDocument(text).toJS();
  if (!Array.isArray(entries)) return undefined;
  const matching = entries
    .flatMap((entry) => (Array.isArray(entry?.insert) ? [entry, ...entry.insert] : [entry]))
    .filter((entry) => entry?.id === "agentdeck-mcp" || entry?.config?.serverName === "agent_hub");
  if (matching.length > 1)
    throw new HubError("SETUP_ENTRY_CONFLICT", "DSH 桌面补丁里已有多个 agent_hub 条目。");
  return matching[0];
}

export function insertDshEntry(original: string | null, entry: DshMcpEntry, id: string) {
  const patch = { insert: [entry] };
  const source = original ?? "",
    bom = source.startsWith("\uFEFF") ? "\uFEFF" : "",
    plain = source.slice(bom.length);
  const doc = patchDocument(plain);
  const seq = isSeq(doc.contents) ? doc.contents : undefined,
    nl = plain.includes("\r\n") ? "\r\n" : "\n";
  let position = plain.search(/^\.\.\.(?:[ \t]|\r?$)/m);
  if (position < 0) position = plain.length;
  let content = stringify([patch], { lineWidth: 0 }).trimEnd().replaceAll("\n", nl);
  let prefix = position > 0 && !plain.slice(0, position).endsWith("\n") ? nl : "";
  if (seq?.flow && seq.range) {
    position = seq.range[1] - 1;
    const last = seq.items.at(-1);
    const end = last && typeof last === "object" && "range" in last ? last.range?.[1] : undefined;
    const separator =
      typeof end === "number" &&
      !plain
        .slice(end, position)
        .replace(/#[^\r\n]*/g, "")
        .includes(",")
        ? ","
        : "";
    prefix = separator + nl;
    content = JSON.stringify(patch);
  }
  const block =
    prefix + ["# >>> AgentDeck agent_hub " + id, content, "# <<< AgentDeck agent_hub " + id, ""].join(nl);
  return { block, output: bom + plain.slice(0, position) + block + plain.slice(position) };
}
