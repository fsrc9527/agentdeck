import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResult, toolSchemas, type HubIdentity, type ToolName } from "@agentdeck/protocol";
import { redact } from "../db/redact.js";
import type { Hub } from "../hub.js";

const descriptions: Record<ToolName, string> = {
  hub_list_agents:
    "List only Agents explicitly opened in AgentDeck. Includes the caller's collaboration role.",
  hub_inspect_capabilities:
    "Discover an open Agent's real model IDs, per-model reasoning efforts, modes, and native commands.",
  hub_get_snapshot:
    "Read an open Agent's current page or saved session. Start with compact overview. Use detail_level=turns for full dialogue; continue text/tools with turn_id and the returned next_text_offset/next_step_offset. Read a raw step with step_id, and use next_output_offset for its remaining output.",
  hub_search_context:
    "Search open Agents' transcripts, tool outputs, and shared board using local full-text search.",
  hub_dispatch:
    "As Master, dispatch a bounded task to an open Agent. You can use your own instance_id for a separate conversation: use spawn_tab or resume_session with a different session_id from your current conversation. Returns an asynchronous task ID by default. File writes require approval. For parallel writes in a Git project, use isolation=git_worktree in new sessions; each session gets a separate copy and human-reviewed merging. Omitted isolation inherits the resumed session.",
  hub_wait_tasks:
    "Wait for any or all dispatched tasks with bounded output. A wait timeout leaves running tasks active.",
  hub_control_task:
    "Read task status, cancel a turn, or continue its original session with optional model and effort choices. Follow-ups reuse the same shared or isolated workspace; cancellation retains isolated files for review.",
  hub_post_board: "Share a concise intermediate result on a named collaboration channel.",
  hub_read_board: "Read shared board entries from currently open Agent authors.",
};

export function createMcpServer(hub: Hub, identity: HubIdentity) {
  const server = new McpServer(
    { name: "agent-hub", version: "0.1.0" },
    {
      instructions:
        "Use the active pool for scoped collaboration. Read overview snapshots before requesting full turns. Use async dispatch and wait for independent tasks. Keep follow-ups in the original session. Role and write approvals are enforced by AgentDeck.",
    },
  );
  for (const name of Object.keys(toolSchemas) as ToolName[]) {
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: toolSchemas[name],
        annotations: {
          readOnlyHint: [
            "hub_list_agents",
            "hub_inspect_capabilities",
            "hub_get_snapshot",
            "hub_search_context",
            "hub_wait_tasks",
            "hub_read_board",
          ].includes(name),
          openWorldHint: false,
        },
      },
      async (args: unknown, extra: { signal: AbortSignal }) => {
        try {
          const result = await hub.call(name, args, identity, extra.signal);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            structuredContent: result,
          };
        } catch (error) {
          const result = redact(errorResult(error));
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            structuredContent: result,
            isError: true,
          };
        }
      },
    );
  }

  const read = async (uri: URL) => {
    const resource = await hub.readResource(uri.href, identity);
    return { contents: [{ uri: uri.href, ...resource }] };
  };
  server.registerResource("active-pool", "agent://open", { mimeType: "application/json" }, read);
  for (const [name, template, mime] of [
    ["current-page", "agent://{instanceId}/current", "text/markdown"],
    ["sessions", "agent://{instanceId}/sessions", "application/json"],
    ["session", "agent://{instanceId}/sessions/{sessionId}", "text/markdown"],
    ["capabilities", "agent://{instanceId}/capabilities", "application/json"],
    ["board", "agent://board/{channel}", "text/markdown"],
  ] as const) {
    server.registerResource(
      name,
      new ResourceTemplate(template, { list: undefined }),
      { mimeType: mime },
      read,
    );
  }
  return server;
}
