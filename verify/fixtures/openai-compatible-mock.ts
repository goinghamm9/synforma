import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for a model server that speaks OpenAI's chat completions (Ollama, vLLM, a gateway). It listens on a free
 * port of 127.0.0.1, answers POST /v1/chat/completions with the prepared replies in order (then with `fallback`, when
 * one is set) and keeps what it was sent. No key, no network.
 */

export interface MockReply {
  status?: number;
  headers?: Record<string, string>;
  /** Sent as JSON, or as it is when it is a string. */
  body?: unknown;
  /** Never answer. The request's `abandoned` turns true when the caller gives up. */
  hang?: boolean;
}

export interface MockRequest {
  url: string;
  headers: IncomingHttpHeaders;
  raw: string;
  /** The caller closed the connection before it had an answer. */
  abandoned: boolean;
  body: { model: string; messages: { role: string; content: string }[]; response_format: { type: string } } & Record<string, unknown>;
}

/** The reply of a model that answered with `value`. */
export function completion(value: unknown, over: Record<string, unknown> = {}): MockReply {
  return { body: { model: "mock-reported", usage: { prompt_tokens: 1000, completion_tokens: 200 }, choices: [{ message: { role: "assistant", content: JSON.stringify(value) }, finish_reason: "stop" }], ...over } };
}

export async function startMock(fallback?: (request: MockRequest) => MockReply) {
  const requests: MockRequest[] = [];
  const replies: MockReply[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      const send = ({ status = 200, headers = {}, body = "", hang }: MockReply) => {
        if (hang) return;
        res.writeHead(status, { "content-type": "application/json", connection: "close", ...headers });
        res.end(typeof body === "string" ? body : JSON.stringify(body));
      };
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") return send({ status: 404, body: { error: { message: `mock: ${req.method} ${req.url} is not served` } } });
      const request: MockRequest = { url: req.url, headers: req.headers, raw, abandoned: false, body: JSON.parse(raw) as MockRequest["body"] };
      requests.push(request);
      res.on("close", () => (request.abandoned = !res.writableFinished));
      send(replies.shift() ?? fallback?.(request) ?? { status: 500, body: { error: { message: "mock: no reply prepared" } } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    /** What MODEL_ENDPOINT_<NAME>_BASE_URL is set to. */
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    /** Queue replies for the next requests. */
    prepare: (...next: MockReply[]) => void replies.push(...next),
    /** Also ends the requests left hanging. */
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
