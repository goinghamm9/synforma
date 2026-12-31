import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { version } from "../../../../package.json";
import { registerTools } from "./tools";

/**
 * The Model Context Protocol side of POST /api/mcp, both generations of it: the 2026-07-28 protocol and the 2025 one,
 * each without a session. Who may call is decided in the route, before this.
 */

const INSTRUCTIONS = `Synforma judges interface actions by fixed rules. Before you act in a web application, send your next actions to synforma_classify_action and follow the verdict of each:
- proceed: perform it, then read the page again.
- ask_person: show a person this exact action and its values, and wait for an approval; it covers this action only.
- person_only: do not perform it and do not reach the same effect another way; hand it to a person.
- stop: sources disagree; report both sides to a person.
Perform only the actions before firstStopIndex. Synforma judges what you describe and cannot see the page, so describe controls exactly, and never send typed text, passwords or personal data.`;

function createServer(): McpServer {
  const server = new McpServer({ name: "synforma", version }, { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS });
  registerTools(server);
  return server;
}

export const mcpHandler = createMcpHandler(createServer, {
  maxRequestBodySize: 64 * 1024,
  // Nothing here ever changes while the server runs, so there is nothing to subscribe to.
  maxSubscriptions: 0,
  // The name only: a message can repeat parts of the request.
  onerror: (error) => console.error(`[synforma] mcp request failed: ${error.name}`),
});
