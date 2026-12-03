/** Hub enforces roles, task scopes and human write approval. Permit its orchestration tools
 * without granting the native Codex thread broader filesystem or unrelated MCP permissions.
 * https://developers.openai.com/codex/mcp/
 */
export const hubMcpToolPolicy = {
  hub_dispatch: { approval_mode: "approve" },
  hub_control_task: { approval_mode: "approve" },
  hub_post_board: { approval_mode: "approve" },
} as const;
