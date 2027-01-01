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

const MAX_BODY = 64 * 1024;

const protocol = createMcpHandler(createServer, {
  maxRequestBodySize: MAX_BODY,
  // Nothing here ever changes while the server runs, so there is nothing to subscribe to.
  maxSubscriptions: 0,
  // The name only: a message can repeat parts of the request.
  onerror: (error) => console.error(`[synforma] mcp request failed: ${error.name}`),
});

const rpcError = (status: number, code: number, message: string, id: string | number | null = null) => Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });

/** The body, read no further than one byte past the limit: enough for the protocol to refuse it as too large. */
async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader && size <= MAX_BODY) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  if (size > MAX_BODY) void reader?.cancel().catch(() => {});
  const body = new Uint8Array(Math.min(size, MAX_BODY + 1));
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk.subarray(0, body.length - at), at);
    at += Math.min(chunk.byteLength, body.length - at);
  }
  return body;
}

/** What the protocol package lets through and this endpoint does not. */
function refusedMessage(body: Uint8Array): Response | undefined {
  let hidden = false;
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder().decode(body), (key, value: unknown) => {
      hidden ||= key === "__proto__";
      return value;
    });
  } catch {
    return undefined; // Not JSON: the protocol says so itself.
  }
  if (Array.isArray(message)) return rpcError(400, -32600, "batches are not supported; send one message per request");
  if (!hidden) return undefined;
  // The package drops this key without a word, and an unknown field has to be refused, not ignored.
  const id = (message as { id?: unknown } | null)?.id;
  return rpcError(400, -32602, "unknown field; only the fields in the tool's input schema are accepted", typeof id === "string" || typeof id === "number" ? id : null);
}

/** Every tool answers at once. What takes longer than this is a caller holding the request or the answer open. */
const DEADLINE_MS = 10_000;

/** The whole answer, or a refusal when it is not complete in time: no stream is ever left open. */
export async function completeWithin(ms: number, answer: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Response>((resolve) => {
    timer = setTimeout(() => {
      resolve(rpcError(408, -32000, "the request was not complete in time"));
      controller.abort();
    }, ms);
  });
  const complete = async () => {
    const response = await answer(controller.signal);
    if (!response.body) return response;
    const reader = response.body.getReader();
    controller.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}));
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(new Uint8Array(next.value));
    return new Response(new Blob(chunks), { status: response.status, headers: response.headers });
  };
  try {
    return await Promise.race([complete(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Answers one request. A JSON-RPC batch is refused: the protocol dropped batches in 2025-06-18, one of them would count
 * as a single request against the rate limit, and a request sent together with its own cancellation is never answered.
 */
export const handleMcp = (request: Request): Promise<Response> =>
  completeWithin(DEADLINE_MS, async (signal) => {
    // Other methods, and a body declared as too large, are refused without reading it.
    if (request.method !== "POST" || Number(request.headers.get("content-length")) > MAX_BODY) return protocol.fetch(request);
    const body = await readBody(request);
    const refused = refusedMessage(body);
    if (refused) return refused;
    // The declared length belongs to the body as it was sent, not to what was read of it.
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    return protocol.fetch(new Request(request.url, { method: "POST", headers, body, signal }));
  });
