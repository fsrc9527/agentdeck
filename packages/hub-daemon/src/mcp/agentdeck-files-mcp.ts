import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { WorkspaceFiles } from "./workspace-files.js";

const root = process.env.AGENTDECK_WORKSPACE_ROOT;
if (!root || !isAbsolute(root)) throw new Error("The approved workspace is required.");
const path = realpathSync(root);
if (!statSync(path).isDirectory()) throw new Error("The approved workspace must be a directory.");
const files = new WorkspaceFiles(path);
const server = new McpServer({ name: "agentdeck-files", version: "0.1.0" }, { capabilities: { tools: {} } });
const result = (path: string) => ({ content: [{ type: "text" as const, text: "Updated " + path }] });
if (process.env.AGENTDECK_WORKSPACE_WRITE === "1") {
  server.registerTool(
    "write_file",
    {
      description: "Create or replace a UTF-8 text file inside the approved workspace.",
      _meta: { "anthropic/alwaysLoad": true },
      inputSchema: { path: z.string().min(1).max(1024), content: z.string().max(4 * 1024 * 1024) },
    },
    async (input) => result(await files.write(input.path, input.content)),
  );
  server.registerTool(
    "edit_file",
    {
      description: "Replace one unique exact substring of a UTF-8 file inside the approved workspace.",
      _meta: { "anthropic/alwaysLoad": true },
      inputSchema: {
        path: z.string().min(1).max(1024),
        old_text: z
          .string()
          .min(1)
          .max(4 * 1024 * 1024),
        new_text: z.string().max(4 * 1024 * 1024),
      },
    },
    async (input) => result(await files.edit(input.path, input.old_text, input.new_text)),
  );
}
await server.connect(new StdioServerTransport());
