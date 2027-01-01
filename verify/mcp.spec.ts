/**
 * The MCP endpoint, POST /api/mcp (no browser, no key, no network). Run from the repository root:
 *   npx tsx verify/mcp.spec.ts
 * Calls the route handlers with Request objects: through the official client in both protocol generations, and by hand
 * for what a client hides. Verifies the order of the checks in front of the protocol, the token, the limits, the refusals,
 * that no request holds a stream open, the three tools and what they publish about themselves, that no tool leaves the
 * process or keeps anything, and that nothing sent is logged or repeated in a header.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns";
import fs, { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import ts from "typescript";
import { DELETE, GET, OPTIONS, PATCH, POST, PUT } from "../app/api/mcp/route";
import { GET as getStatus } from "../app/api/mcp/status/route";
import { gateAction, OWN_RULES, type ProposedAction } from "../lib/synforma/engine/gate";
import { DEFAULT_RULES } from "../lib/synforma/engine/trust";
import { configuredTokens, isAuthorized } from "../lib/synforma/server/mcp/auth";
import { completeWithin } from "../lib/synforma/server/mcp/handler";
import { describeVocabulary } from "../lib/synforma/interaction/vocabulary";
import { CallerLimits } from "../lib/synforma/server/mcp/limits";
import { classifyActions, structureObjective } from "../lib/synforma/server/mcp/tools";
import { AGREES, COMMITS, DESTROYS, ENDS, identifier, LEAVES, list, ORDINARY, pick, random, RESIDUE, rows, SAFE, SHOWS, STEPS, STORED, UNKNOWN, VIEW } from "./fixtures/control-names";

// This spec's own lines go through the original stream; everything else that is written counts as logged.
const stdout = process.stdout.write.bind(process.stdout);
const print = (line: string) => void stdout(`${line}\n`);

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  print(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

const logged: string[] = [];
for (const method of ["log", "error", "warn", "info", "debug", "trace"] as const) console[method] = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
for (const stream of [process.stdout, process.stderr]) stream.write = ((chunk: unknown) => logged.push(String(chunk)) > 0) as typeof stream.write;

// No tool may need a key, a store or the network.
for (const name of Object.keys(process.env)) if (/_API_KEY$|_API_TOKEN$|^(ANTHROPIC|OPENAI|GEMINI|XAI|GROK|TYPESAFE|CLOUDFLARE|PLANNER|DECIDE|DECISION|JEV|NETLIFY|SYNFORMA)_/.test(name)) delete process.env[name];
let fetched = 0;
globalThis.fetch = (() => {
  fetched += 1;
  throw new Error("this spec allows no network");
}) as typeof fetch;

/** Whatever a tool could do beyond answering: write a file, open a connection, look up a name, start a program. */
const effects: string[] = [];
function spy(owner: object, names: string[]) {
  const o = owner as Record<string, (...args: unknown[]) => unknown>;
  for (const name of names) {
    const original = o[name];
    o[name] = function (this: unknown, ...args: unknown[]) {
      effects.push(name);
      return original.apply(this, args);
    };
  }
}
spy(fs, ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "write", "writeSync", "open", "openSync", "createWriteStream", "mkdir", "mkdirSync", "rename", "renameSync", "rm", "rmSync", "unlink", "unlinkSync"].filter((n) => n in fs));
spy(fs.promises, ["writeFile", "appendFile", "open", "mkdir", "rename", "rm", "unlink"]);
spy(net.Socket.prototype, ["connect"]);
spy(http, ["request", "get"]);
spy(https, ["request", "get"]);
spy(http2, ["connect"]);
spy(tls, ["connect"]);
spy(dgram, ["createSocket"]);
spy(dns, ["lookup", "resolve", "resolve4", "resolve6", "resolveTxt", "resolveAny"]);
spy(dns.promises, ["lookup", "resolve", "resolve4", "resolve6", "resolveTxt", "resolveAny"]);
spy(childProcess, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);

const URL_ = "https://synforma.example/api/mcp";
const TOKEN = "first-token-0123456789-abcdefghijklmnop";
const OTHER = "other-token-0123456789-abcdefghijklmnop";
const TOOLS = ["synforma_classify_action", "synforma_read_rules", "synforma_structure_objective"];

let clients = 0;
/** Each request comes from another address unless a check says otherwise, so the limit per client does not interfere. */
const headers = (extra: Record<string, string | undefined> = {}) => {
  const all: Record<string, string | undefined> = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": `10.0.0.${++clients}`, ...extra };
  return Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined));
};
type Handler = (request: Request) => Promise<Response>;
const HANDLERS: Record<string, Handler> = { GET, POST, DELETE, OPTIONS, PUT, PATCH };
/** Header lines of every answer, and how many requests with the token got as far as the protocol. */
const answered: string[] = [];
let served = 0;
async function send(request: Request): Promise<Response> {
  const response = await HANDLERS[request.method](request);
  answered.push(...[...response.headers].map(([k, v]) => `${response.status} ${k}: ${v}`));
  if (configuredTokens().length && ![401, 403, 429].includes(response.status)) served += 1;
  return response;
}
const post = (body: unknown, extra?: Record<string, string | undefined>) => send(new Request(URL_, { method: "POST", headers: headers(extra), body: typeof body === "string" ? body : JSON.stringify(body) }));

interface Rpc { id?: unknown; result?: Record<string, unknown> & { isError?: boolean; structuredContent?: unknown; content?: { type: string; text: string }[]; tools?: { name: string }[] }; error?: { code: number; message: string } }
/** The one JSON-RPC message in a reply, from a JSON body or an event stream. */
async function read(response: Response): Promise<Rpc> {
  const text = await response.text();
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) return JSON.parse(text) as Rpc;
  const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
  if (data.length !== 1) throw new Error(`${data.length} messages in the stream`);
  return JSON.parse(data[0]) as Rpc;
}

const call2025 = (method: string, params?: unknown, extra?: Record<string, string | undefined>) => post({ jsonrpc: "2.0", id: 7, method, params }, { "mcp-protocol-version": "2025-11-25", ...extra });
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const call2026 = (method: string, params: Record<string, unknown> = {}, extra: Record<string, string | undefined> = {}) =>
  post({ jsonrpc: "2.0", id: 7, method, params: { ...params, _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}), ...extra });
const tool = async (name: string, args: unknown) => (await read(await call2025("tools/call", { name, arguments: args }))).result!;

const DEMO = [
  { kind: "click", role: "button", name: "Next" },
  { kind: "type", role: "textbox", name: "Amount", inForm: true },
  { kind: "click", role: "button", name: "Create order" },
  { kind: "click", role: "button", name: "Delete order" },
] as const;

async function token() {
  const status = async () => ({ response: await getStatus(), configured: configuredTokens().length });
  for (const [label, value] of [["no token", undefined], ["an empty token", ""], ["a token of 31 characters", "x".repeat(31)], ["only short tokens", `${"x".repeat(31)}, ${"y".repeat(20)}`], ["a phrase with spaces", "correct horse battery staple is my long pass phrase"], ["a token pasted with its scheme", `Bearer ${TOKEN}`], ["a token no header can carry", "\u{1F511}".repeat(20)]] as const) {
    if (value === undefined) delete process.env.SYNFORMA_MCP_TOKEN;
    else process.env.SYNFORMA_MCP_TOKEN = value;
    const r = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: /^[\x20-\x7e]*$/.test(value ?? "") ? `Bearer ${value}` : undefined });
    const others = [...(await Promise.all(["GET", "DELETE", "OPTIONS", "PUT", "PATCH"].map((method) => send(new Request(URL_, { method }))))), await post("{", { origin: "https://evil.example", authorization: undefined })];
    check(`${label}: 404, whatever is asked`, r.status === 404 && others.every((o) => o.status === 404) && JSON.stringify(await r.json()) === '{"error":"not found"}' && r.headers.get("cache-control") === "no-store");
    const s = await status();
    check(`${label}: status says not configured`, JSON.stringify(await s.response.json()) === '{"configured":false}' && s.response.headers.get("cache-control") === "no-store");
  }

  process.env.SYNFORMA_MCP_TOKEN = "x".repeat(32);
  check("a token of exactly 32 characters opens it", (await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: `Bearer ${"x".repeat(32)}` })).status === 200);
  process.env.SYNFORMA_MCP_TOKEN = ` ${TOKEN} , short,${OTHER}`;
  check("several tokens: read, trimmed, short ones dropped", configuredTokens().join() === `${TOKEN},${OTHER}`);
  check("status says configured and nothing else", JSON.stringify(await (await getStatus()).json()) === '{"configured":true}');
  const authorized = (authorization?: string) => isAuthorized(new Request(URL_, { headers: authorization === undefined ? {} : { authorization } }));
  check("each configured token is accepted, the scheme in any case", [`Bearer ${TOKEN}`, `bearer ${TOKEN}`, `BEARER ${OTHER}`].every(authorized));
  check("anything else is not", [undefined, "", TOKEN, "Bearer", "Bearer ", "Bearer short", `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, `Bearer ${TOKEN} ${OTHER}`, `Bearer ${TOKEN},${OTHER}`, `Bearer ${TOKEN.toUpperCase()}`].every((a) => !authorized(a)));
  process.env.SYNFORMA_MCP_TOKEN = TOKEN;
  check("the variable is read on every call: a token that was taken out no longer works", authorized(`Bearer ${TOKEN}`) && !authorized(`Bearer ${OTHER}`));

  for (const [label, authorization] of [["missing", undefined], ["wrong", `Bearer ${OTHER}`]] as const) {
    const r = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization });
    check(`${label} bearer: 401`, r.status === 401 && r.headers.get("www-authenticate") === 'Bearer realm="synforma"' && r.headers.get("cache-control") === "no-store" && JSON.stringify(await r.json()) === '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"unauthorized"}}');
  }
  for (const method of ["GET", "DELETE", "OPTIONS", "PUT", "PATCH"]) check(`${method} without a token: 401, not the protocol's answer`, (await send(new Request(URL_, { method }))).status === 401);
  // Every token is compared, also after one that matched, so that the time does not say which one it was.
  process.env.SYNFORMA_MCP_TOKEN = `${TOKEN},${OTHER},${"z".repeat(40)}`;
  const { timingSafeEqual } = crypto;
  let compared = 0;
  crypto.timingSafeEqual = ((a, b) => {
    compared += 1;
    return timingSafeEqual(a, b);
  }) as typeof timingSafeEqual;
  const counts = [TOKEN, OTHER, "w".repeat(40)].map((t) => {
    compared = 0;
    authorized(`Bearer ${t}`);
    return compared;
  });
  crypto.timingSafeEqual = timingSafeEqual;
  process.env.SYNFORMA_MCP_TOKEN = TOKEN;
  check("every configured token is compared, whether or not one matched", counts.join() === "3,3,3", counts.join());
  // How long a comparison takes cannot be tested reliably, so this reads the source.
  const source = readFileSync(path.join(__dirname, "..", "lib", "synforma", "server", "mcp", "auth.ts"), "utf8");
  check("tokens are compared as digests with timingSafeEqual, and in no other way", /timingSafeEqual\(sentDigest, digest\(token\)\)/.test(source) && !/sent\w*\s*[!=]==|\.includes\(sent|===?\s*token\b/.test(source));
}

async function order() {
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const foreign = await post(ping, { origin: "https://evil.example" });
  check("a foreign Origin: 403, with a valid token too", foreign.status === 403 && JSON.stringify(await foreign.json()) === '{"error":"request origin not allowed"}');
  check("a foreign Origin without a token: 403, before the token is looked at", (await post(ping, { origin: "https://evil.example", authorization: undefined })).status === 403);
  check("Origin null: 403", (await post(ping, { origin: "null" })).status === 403);
  check("a foreign Origin: 403, whatever Sec-Fetch-Site says", (await Promise.all(["same-origin", "same-site", "none"].map((site) => post(ping, { origin: "https://evil.example", "sec-fetch-site": site })))).every((r) => r.status === 403));
  check("a foreign Origin: 403 for every method", (await Promise.all(["GET", "OPTIONS", "PUT"].map((method) => send(new Request(URL_, { method, headers: headers({ origin: "https://evil.example" }) }))))).every((r) => r.status === 403));
  const own = await post(ping, { origin: "https://synforma.example" });
  check("the site's own Origin and none at all are allowed", own.status === 200 && (await post(ping)).status === 200);
  const guessing = Array.from({ length: 240 }, () => post(ping, { authorization: undefined, "x-forwarded-for": "192.0.2.1" }));
  const statuses = new Set((await Promise.all(guessing)).map((r) => r.status));
  const limited = await post(ping, { authorization: `Bearer ${OTHER}`, "x-forwarded-for": "192.0.2.1" });
  const wait = ((await limited.json()) as { retryAfterSeconds: number }).retryAfterSeconds;
  check("240 requests a minute per client without a valid token, then 429 with Retry-After", statuses.size === 1 && statuses.has(401) && limited.status === 429 && limited.headers.get("retry-after") === String(wait) && wait > 40 && wait <= 60, `${wait}`);
  check("whoever has the token is not affected, at the same address too", (await post(ping, { "x-forwarded-for": "192.0.2.1" })).status === 200);
  // The holder's own limit, and that it leaves the strangers' alone.
  const holding = await Promise.all(Array.from({ length: 241 }, () => post(ping, { "x-forwarded-for": "192.0.2.2" })));
  check("240 requests a minute per client with a valid token, then 429", holding.filter((r) => r.status === 200).length === 240 && holding.at(-1)!.status === 429 && (await post(ping, { authorization: undefined, "x-forwarded-for": "192.0.2.2" })).status === 401);
  // Nothing on a refusal says more than the refusal: not how many tokens there are, nor how much of a limit is left.
  const names = (r: Response) => [...r.headers.keys()].sort().join();
  const token = process.env.SYNFORMA_MCP_TOKEN;
  delete process.env.SYNFORMA_MCP_TOKEN;
  const missing = await post(ping);
  process.env.SYNFORMA_MCP_TOKEN = token;
  const refused = [missing, await post(ping, { origin: "https://evil.example" }), await post(ping, { authorization: undefined }), limited].map((r) => `${r.status} ${names(r)}${r.headers.get("cache-control") === "no-store" ? "" : " stored"}`);
  check("refusals carry only the headers they need", refused.join("; ") === "404 cache-control,content-type; 403 cache-control,content-type; 401 cache-control,content-type,www-authenticate; 429 cache-control,content-type,retry-after", refused.join("; "));
  check("the Origin is checked before the limit", (await post(ping, { "x-forwarded-for": "192.0.2.1", origin: "https://evil.example" })).status === 403);
  check("another client is not affected", (await post(ping)).status === 200);
}

/** The windows themselves, with a given clock. */
function limits() {
  const from = (address: string) => new Headers({ "x-forwarded-for": address });
  const stored = (o: unknown): number => (o instanceof Map ? [...o.values()].reduce((n: number, v) => n + stored(v), 0) : Array.isArray(o) ? o.length : o && typeof o === "object" ? Object.values(o).reduce((n: number, v) => n + stored(v), 0) : 0);
  const limits = new CallerLimits();
  for (let i = 0; i < 50_000; i++) limits.take(from(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`), i % 2 === 0, 1_000_000);
  const kept = stored(limits);
  // At most 2,000 addresses are followed on each side, one request each here, and 600 requests in all.
  check("limits: 50,000 addresses in a minute leave a bounded number of entries", kept > 0 && kept <= 2 * (2_000 + 600), `${kept}`);
  check("limits: counted again a minute later", limits.take(from("192.0.2.9"), true, 1_000_000) > 0 && limits.take(from("192.0.2.9"), true, 1_060_001) === 0);
  const source = readFileSync(path.join(__dirname, "..", "app", "api", "mcp", "route.ts"), "utf8");
  check("limits: the endpoint has no other window", /new CallerLimits\(\)/.test(source) && !/SlidingWindow|RequestLimiter|Infinity/.test(source));
}

async function officialClient() {
  for (const mode of ["legacy", "auto"] as const) {
    const versions = new Set<string | null>();
    const types = new Set<string | undefined>();
    const client = new Client({ name: "spec", version: "1" }, { versionNegotiation: { mode } });
    const transport = new StreamableHTTPClientTransport(new URL(URL_), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      fetch: async (url, init) => {
        const request = new Request(url, init);
        request.headers.set("x-forwarded-for", `10.1.0.${++clients}`);
        versions.add(request.headers.get("mcp-protocol-version"));
        const response = await send(request);
        if (response.status === 200) types.add(response.headers.get("content-type")?.split(";")[0]);
        return response;
      },
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    check(`client ${mode}: exactly the three tools`, tools.map((t) => t.name).sort().join() === TOOLS.join());
    check(`client ${mode}: read-only, idempotent, closed world, and an object for output`, tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations.idempotentHint === true && t.annotations.openWorldHint === false && t.outputSchema?.type === "object" && t.inputSchema.type === "object"));
    const args: Record<string, Record<string, unknown>> = { synforma_classify_action: { actions: DEMO }, synforma_read_rules: { section: "all" }, synforma_structure_objective: { objective: "Account executives must create an opportunity.\n1. A budget" } };
    for (const name of TOOLS) {
      const r = await client.callTool({ name, arguments: args[name] });
      const content = r.content as { type: string; text: string }[];
      check(`client ${mode}: ${name}`, !r.isError && content.length === 1 && JSON.stringify(JSON.parse(content[0].text)) === JSON.stringify(r.structuredContent));
    }
    const modern = mode === "auto";
    check(`client ${mode}: speaks ${modern ? "2026-07-28, answered in JSON" : "2025-11-25, answered as an event stream"}`, versions.has(modern ? "2026-07-28" : "2025-11-25") && !versions.has(modern ? "2025-11-25" : "2026-07-28") && [...types].join() === (modern ? "application/json" : "text/event-stream"), `${[...versions].join()} ${[...types].join()}`);
    await client.close();
  }
}

async function raw2025() {
  const initialize = async (protocolVersion: string) => (await read(await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "spec", version: "1" } } }))).result!;
  const first = await initialize("2025-11-25");
  const { version } = JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8")) as { version: string };
  check("2025: initialize echoes the version and names the server", first.protocolVersion === "2025-11-25" && JSON.stringify(first.serverInfo) === JSON.stringify({ name: "synforma", version }) && JSON.stringify(first.capabilities) === '{"tools":{"listChanged":false}}');
  check("2025: the instructions name the tool to call first and all four verdicts", ["synforma_classify_action", "proceed", "ask_person", "person_only", "stop"].every((w) => String(first.instructions).includes(w)));
  check("2025: an unknown version is answered with 2025-11-25", (await initialize("2099-01-01")).protocolVersion === "2025-11-25");
  const notified = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  check("2025: notifications/initialized is 202 without a body", notified.status === 202 && (await notified.text()) === "");
  const list = await call2025("tools/list");
  check("2025: an answer may not be kept by a cache", /\bno-(?:cache|store)\b/.test(list.headers.get("cache-control") ?? ""), list.headers.get("cache-control") ?? "none");
  check("2025: tools/list, as an event stream", list.headers.get("content-type") === "text/event-stream" && (await read(list)).result!.tools!.length === 3);
  const called = await read(await call2025("tools/call", { name: TOOLS[1], arguments: {} }));
  check("2025: tools/call", called.id === 7 && called.result!.isError !== true);
  check("2025: ping", JSON.stringify((await read(await call2025("ping"))).result) === "{}");
  check("2025: a version nobody knows in the header is 400", (await call2025("ping", undefined, { "mcp-protocol-version": "2099-01-01" })).status === 400);
  check("2025: an answer nobody accepts is 406", (await call2025("ping", undefined, { accept: undefined })).status === 406);
  check("2025: unknown method -32601", (await read(await call2025("nope"))).error?.code === -32601);
  check("2025: unknown tool -32602", (await read(await call2025("tools/call", { name: "nope", arguments: {} }))).error?.code === -32602);
}

async function raw2026() {
  const discover = await call2026("server/discover");
  const found = (await read(discover)).result!;
  check("2026: server/discover, in JSON and not stored", (found.supportedVersions as string[]).join() === "2026-07-28" && discover.headers.get("content-type") === "application/json" && discover.headers.get("cache-control") === "no-store");
  check("2026: tools/list", (await read(await call2026("tools/list"))).result!.tools!.map((t) => t.name).sort().join() === TOOLS.join());
  const called = (await read(await call2026("tools/call", { name: TOOLS[0], arguments: { actions: DEMO } }))).result!;
  check("2026: tools/call", (called.structuredContent as { firstStopIndex: number }).firstStopIndex === 2);
  check("2026: unknown method -32601", (await read(await call2026("nope"))).error?.code === -32601);
  check("2026: unknown tool -32602", (await read(await call2026("tools/call", { name: "nope", arguments: {} }))).error?.code === -32602);
  for (const missing of ["mcp-protocol-version", "mcp-method", "mcp-name"]) {
    const r = await call2026("tools/call", { name: TOOLS[1], arguments: {} }, { [missing]: undefined });
    check(`2026: without ${missing} 400 and -32020`, r.status === 400 && (await read(r)).error?.code === -32020);
  }
  const refusedWith = async (response: Response, status: number, code: number) => response.status === status && (await read(response)).error?.code === code;
  const unsupported = { "io.modelcontextprotocol/protocolVersion": "2099-01-01", "io.modelcontextprotocol/clientCapabilities": {} };
  check("2026: a version nobody supports is refused with -32022", await refusedWith(await post({ jsonrpc: "2.0", id: 7, method: "tools/list", params: { _meta: unsupported } }, { "mcp-protocol-version": "2099-01-01", "mcp-method": "tools/list" }), 400, -32022));
  for (const [what, extra] of [["version", { "mcp-protocol-version": "2025-11-25" }], ["method", { "mcp-method": "tools/list" }], ["tool", { "mcp-name": TOOLS[2] }]] as const) {
    check(`2026: a header that names another ${what} than the body is refused with -32020`, await refusedWith(await call2026("tools/call", { name: TOOLS[1], arguments: {} }, extra), 400, -32020));
  }
  const listen = await call2026("subscriptions/listen", { notifications: { toolsListChanged: true } });
  const ended = await Promise.race([read(listen), new Promise<undefined>((done) => setTimeout(() => done(undefined), 2_000))]);
  check("2026: subscriptions/listen is refused and holds no stream open", ended?.error?.code === -32603 && listen.headers.get("content-type") === "application/json");
}

/** What a caller can do to keep an answer from ending. */
async function heldOpen() {
  const within = (ms: number, response: Promise<Response>) => Promise.race([response.then(async (r) => ({ status: r.status, message: await read(r) })), new Promise<undefined>((done) => setTimeout(() => done(undefined), ms))]);
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const cancelled = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TOOLS[1], arguments: {} } };
  for (const [label, body] of [["a request with its own cancellation", [ping, cancelled]], ["a call with its own cancellation", [call, cancelled]], ["100 calls", Array.from({ length: 100 }, (_, id) => ({ ...call, id }))], ["one message", [ping]], ["none", []], ["one after white space and a byte order mark", `\uFEFF \n${JSON.stringify([ping, cancelled])}`]] as [string, unknown][]) {
    const r = await within(2_000, post(body));
    check(`a batch, ${label}: 400 and -32600 at once`, r?.status === 400 && r.message.error?.code === -32600, r ? `${r.status}` : "held open");
  }
  check("a batch in the 2026 protocol is refused too", (await within(2_000, post([call, cancelled], { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": TOOLS[1] })))?.status === 400);

  let closed = false;
  const endless = () => new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode(": keepalive\n\n")), cancel: () => void (closed = true) });
  const cut = await within(2_000, completeWithin(50, async () => new Response(endless())));
  check("a stream that does not end is closed at the deadline and answered 408", cut?.status === 408 && closed);
  // The endpoint itself, with a body that never ends and a clock on which its deadline comes at once.
  const { setTimeout: later } = globalThis;
  const asked: number[] = [];
  globalThis.setTimeout = ((run: () => void, ms?: number) => {
    if ((ms ?? 0) >= 5_000) asked.push(ms!);
    return later(run, (ms ?? 0) >= 5_000 ? 50 : ms);
  }) as typeof setTimeout;
  const unfinished = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode("{")) });
  const waited = await within(2_000, send(new Request(URL_, { method: "POST", headers: headers(), body: unfinished, duplex: "half" } as RequestInit)));
  globalThis.setTimeout = later;
  check("the endpoint has that deadline: a body that never ends is answered 408", waited?.status === 408, waited ? `${waited.status}` : "held open");
  check("that deadline is ten seconds", asked.length > 0 && asked.every((ms) => ms === 10_000), asked.join());
  let given: AbortSignal | undefined;
  await completeWithin(20, (signal) => ((given = signal), new Promise(() => {})));
  check("at the deadline the work itself is told to stop", given?.aborted === true);
  // The protocol gets that signal with the request it is handed.
  const signals: unknown[] = [];
  const Original = globalThis.Request;
  globalThis.Request = class extends Original {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      signals.push(init?.signal);
    }
  };
  const sent = new Original(URL_, { method: "POST", headers: headers(), body: JSON.stringify(ping) });
  await send(sent);
  globalThis.Request = Original;
  check("the protocol is handed the signal of the deadline", signals.some((s) => s instanceof AbortSignal));
  let dropped = false;
  const flood = new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array(16 * 1024).fill(32)), cancel: () => void (dropped = true) });
  const over = await within(2_000, send(new Request(URL_, { method: "POST", headers: headers(), body: flood, duplex: "half" } as RequestInit)));
  check("a body over the limit is read no further and let go", over?.status === 413 && dropped);
  check("so is a request that is never answered", (await within(2_000, completeWithin(50, () => new Promise(() => {}))))?.status === 408);
}

async function refusals() {
  const broken = await post("{");
  check("invalid JSON: 400 and -32700", broken.status === 400 && (await read(broken)).error?.code === -32700);
  check("another content type: 415", (await post("{}", { "content-type": "text/plain" })).status === 415);
  check("a body over 64 KB: 413", (await post({ jsonrpc: "2.0", id: 1, method: "ping", params: { x: "x".repeat(64 * 1024) } })).status === 413);
  const sized = (bytes: number) => {
    const empty = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { x: "" } });
    return empty.replace('""', `"${"x".repeat(bytes - empty.length)}"`);
  };
  check("a body of exactly 64 KB is read, one byte more is not", (await post(sized(64 * 1024))).status === 200 && (await post(sized(64 * 1024 + 1))).status === 413);
  const streamed = (bytes: number) => {
    const text = new TextEncoder().encode(sized(bytes));
    let at = 0;
    const body = new ReadableStream<Uint8Array>({ pull: (c) => (at < text.length ? c.enqueue(text.slice(at, (at += 4_096))) : c.close()) });
    return send(new Request(URL_, { method: "POST", headers: headers(), body, duplex: "half" } as RequestInit));
  };
  check("the same for a body that does not say how long it is", (await streamed(64 * 1024)).status === 200 && (await streamed(64 * 1024 + 1)).status === 413 && (await streamed(256 * 1024)).status === 413);
  const never = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode("{")) });
  const declared = await Promise.race([send(new Request(URL_, { method: "POST", headers: headers({ "content-length": "1000000000" }), body: never, duplex: "half" } as RequestInit)), new Promise<undefined>((done) => setTimeout(() => done(undefined), 2_000))]);
  check("a body declared as too large is refused without waiting for it", declared?.status === 413);
  for (const method of ["GET", "DELETE", "OPTIONS", "PUT", "PATCH"]) {
    const r = await send(new Request(URL_, { method, headers: headers() }));
    check(`${method}: 405 with Allow: POST`, r.status === 405 && r.headers.get("allow") === "POST");
  }

  const action = { kind: "click", name: "Next" };
  const bad: [string, string, unknown][] = [
    ["typed text in a value field", TOOLS[0], { actions: [{ kind: "type", name: "Amount", value: "hunter2" }] }],
    ["evidence", TOOLS[0], { actions: [{ ...action, evidence: "navigates" }] }],
    ["a contract of the caller's own", TOOLS[0], { actions: [action], contract: { rules: [] } }],
    ["no actions", TOOLS[0], { actions: [] }],
    ["21 actions", TOOLS[0], { actions: Array(21).fill(action) }],
    ["an unknown kind", TOOLS[0], { actions: [{ kind: "hover" }] }],
    ["an unknown role", TOOLS[0], { actions: [{ ...action, role: "slider" }] }],
    ["a name over 300 characters", TOOLS[0], { actions: [{ ...action, name: "x".repeat(301) }] }],
    ["an address over 2,000 characters", TOOLS[0], { actions: [{ kind: "navigate", url: `https://a.example/${"x".repeat(2_000)}` }] }],
    ["a dialog's title over 300 characters", TOOLS[0], { actions: [{ ...action, dialogName: "x".repeat(301) }] }],
    ["a key over 40 characters", TOOLS[0], { actions: [{ ...action, key: "x".repeat(41) }] }],
    ["an input type over 40 characters", TOOLS[0], { actions: [{ ...action, inputType: "x".repeat(41) }] }],
    ["a current address over 2,000 characters", TOOLS[0], { actions: [{ ...action, currentUrl: `https://a.example/${"x".repeat(2_000)}` }] }],
    ...["id", "parentId", "harness"].map((field): [string, string, unknown] => [`an actor's ${field} over 80 characters`, TOOLS[0], { actions: [action], actor: { kind: "outside_agent", [field]: "x".repeat(81) } }]),
    ["a field whose name is private", TOOLS[0], { actions: [{ ...action, "hunter2 my password": 1 }] }],
    ["an unknown field for the rules", TOOLS[1], { section: "all", hunter2: 1 }],
    ["an unknown field for an objective", TOOLS[2], { objective: "1. A budget", hunter2: 1 }],
    ["an application's name over 120 characters", TOOLS[2], { objective: "1. A budget", applicationName: "x".repeat(121) }],
    ["commits as text", TOOLS[0], { actions: [{ ...action, commits: "false" }] }],
    ["an actor that claims to be a person", TOOLS[0], { actions: [action], actor: { kind: "person" } }],
    ["an unknown actor field", TOOLS[0], { actions: [action], actor: { kind: "outside_agent", approved: true } }],
    ["an unknown section", TOOLS[1], { section: "secrets" }],
    ["an empty objective", TOOLS[2], { objective: "" }],
    ["an objective over 8,000 characters", TOOLS[2], { objective: "x".repeat(8_001) }],
  ];
  // The protocol package drops this key; the endpoint has to see it first.
  for (const [label, args] of [["at the top", '{"actions":[{"kind":"click","name":"Next"}],"__proto__":"hunter2"}'], ["escaped", '{"actions":[{"kind":"click","name":"Next"}],"\\u005f_proto__":"hunter2"}'], ["in an action", '{"actions":[{"kind":"click","name":"Next","__proto__":{"value":"hunter2"}}]}'], ["in the actor", '{"actions":[{"kind":"click","name":"Next"}],"actor":{"kind":"outside_agent","__proto__":{"approved":true}}}']]) {
    const r = await post(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"${TOOLS[0]}","arguments":${args}}}`, { "mcp-protocol-version": "2025-11-25" });
    const said = await read(r);
    check(`refused: __proto__ ${label}`, r.status === 400 && said.error?.code === -32602 && said.id === 7 && !/hunter2|proto/.test(JSON.stringify(said)));
  }
  for (const [label, name, args] of bad) {
    const r = await tool(name, args);
    check(`refused: ${label}`, r.isError === true && r.structuredContent === undefined && !/hunter2/.test(JSON.stringify(r)));
  }
  const longest = await tool(TOOLS[0], { actions: Array(20).fill({ ...action, name: "x".repeat(300), dialogName: "x".repeat(300), key: "x".repeat(40), inputType: "x".repeat(40) }), actor: { kind: "swarm_worker", id: "x".repeat(80), parentId: "x".repeat(80), harness: "x".repeat(80) } });
  const addresses = await tool(TOOLS[0], { actions: [{ kind: "navigate", url: "https://a.example/".padEnd(2_000, "x"), currentUrl: "https://a.example/".padEnd(2_000, "y") }] });
  const objective = await tool(TOOLS[2], { objective: "1. ".padEnd(8_000, "x"), applicationName: "x".repeat(120) });
  check("accepted: every field at its limit", [longest, addresses, objective].every((r) => r.isError !== true));
}

async function tools() {
  interface Classified { rulesVersion: string; contract: string; actor: unknown; results: { index: number; verdict: string }[]; firstStopIndex: number | null }
  const classified = (await tool(TOOLS[0], { actions: DEMO })).structuredContent as Classified;
  check("classify: the demo", classified.firstStopIndex === 2 && classified.results.map((r) => r.verdict).join() === "proceed,proceed,ask_person,person_only" && classified.rulesVersion === "gate-3" && classified.contract === "default");
  check("classify: each result is the gate's own, with its index", DEMO.every((a, index) => JSON.stringify(classified.results[index]) === JSON.stringify({ index, ...gateAction(a, { kind: "outside_agent" }) })));
  check("classify: the actor defaults to an outside agent and is returned as sent", JSON.stringify(classified.actor) === '{"kind":"outside_agent"}' && JSON.stringify(((await tool(TOOLS[0], { actions: [DEMO[0]], actor: { kind: "swarm_worker", id: "w1", parentId: "q", harness: "h" } })).structuredContent as Classified).actor) === '{"kind":"swarm_worker","id":"w1","parentId":"q","harness":"h"}');
  check("classify: null when nothing stops", ((await tool(TOOLS[0], { actions: [DEMO[0]] })).structuredContent as Classified).firstStopIndex === null);
  const address = JSON.stringify(await tool(TOOLS[0], { actions: [{ kind: "navigate", url: "https://a.example/tok_9f8e/delete?email=ana@b.example", currentUrl: "https://c.example/private" }] }));
  check("classify: a submitted address is not repeated", !/tok_9f8e|ana@|example/.test(address));

  const VERDICTS = ["proceed", "ask_person", "person_only", "stop"];
  interface Rules { rules: unknown; principles: string[]; ownRules: { id: string; because: string }[]; vocabulary?: { destructive: string[]; languages: string[] } }
  const rules = (await tool(TOOLS[1], {})).structuredContent as Rules;
  check("rules: the default contract and the principles, without the word lists", JSON.stringify(rules.rules) === JSON.stringify(DEFAULT_RULES) && rules.vocabulary === undefined);
  check("rules: the five principles", [/^Discovery never commits/, /^Commits need approval/, /^Judgment is left to people/, /^Disagreement stops work/, /^Unknown controls ask/].every((p) => rules.principles.some((x) => p.test(x))));
  // What the principles say has to be what the gate does. Each is repeated here word for word, with checks over generated
  // descriptions that fail when the gate, or the sentence, says something else.
  const judged = (a: Partial<ProposedAction>) => gateAction({ kind: "click", role: "button", ...a }, { kind: "outside_agent" });
  const verdict = (a: Partial<ProposedAction>) => judged(a).verdict;
  const words = (s: string) => s.split(";").map((w) => w.trim());
  const AT = "https://a.example/";
  const ACTIVATED = ["button", "link", "tab", "menuitem"] as const;
  /** Opening an address, of the same site unless it says otherwise. */
  const opens = (url: string, extra: Partial<ProposedAction> = {}) => verdict({ kind: "navigate", role: undefined, url, currentUrl: AT, ...extra });
  const vocabulary = describeVocabulary();
  /** Names that do not get the answer, each written out for the report. */
  const not = (want: string | string[], names: string[], extra: Partial<ProposedAction> = {}) => names.filter((name) => ![want].flat().includes(verdict({ name, ...extra }))).map((name) => `"${name}" ${JSON.stringify(extra)}: ${verdict({ name, ...extra })}`);
  const some = <T>(n: number, make: () => T) => Array.from({ length: n }, make);
  const beside = () => pick(["status", "report", "history", "list", "now", "all", "for Acme", "details", "settings", "3", "menu"]);
  const around = (w: string) => pick([`${w} ${beside()}`, `${beside()} ${w}`, `${beside()} ${w} ${beside()}`]);
  const strict = ["ask_person", "person_only"];
  const ALSO_NOUNS = list("pay; purchase; refund; charge; transfer; archive; trash");
  const destroys = vocabulary.destructive.filter((w) => !ALSO_NOUNS.includes(w));
  const OPENS_A_FORM = list("create; import; share; checkout; order; book; issue; post; update; register; invite; schedule; sign; place; crear; reservar; pedir; emitir; actualizar; registrar; invitar; programar; firmar; importar; compartir");
  const unknownNames = list("Frobnicate; Löschen; 削除; Upgrade; Mark urgent; Duplicate");
  const entries: Partial<ProposedAction>[] = [{ kind: "type", role: "textbox" }, { kind: "select", role: "combobox" }, { kind: "check", role: "checkbox" }, { kind: "check", role: "radio" }, { kind: "click", role: "checkbox" }];
  const claims: [string, string[]][] = [
    ["Discovery never commits: while exploring an application, do not activate a control that creates, changes, sends or deletes anything.", [vocabulary.commit, vocabulary.destructive].flat().flatMap((w) => (["button", "menuitem"] as const).flatMap((role) => not(strict, [w, around(w)], { role })))],
    ["Commits need approval: a person sees the exact action and its values first, and an approval covers that action only.", [
      ...not("ask_person", vocabulary.commit),
      ...(/Show a person this exact action and the values it would submit, and wait\. An approval covers this action only/.test(judged({ name: "Save" }).next) ? [] : ["the next sentence"]),
      // The same commit twice: nothing is remembered from the first.
      ...(classifyActions({ actions: [{ kind: "click", role: "button", name: "Save" }, { kind: "click", role: "button", name: "Save" }], actor: { kind: "outside_agent" } }).results.every((r) => r.verdict === "ask_person") ? [] : ["the second commit"]),
    ]],
    ["Judgment is left to people: a step that needs a person's judgment is not performed for them.", [...SAFE, ...vocabulary.commit, ...vocabulary.destructive, ...unknownNames].flatMap((name) => [{}, ...entries].flatMap((x) => not("person_only", [name], { ...x, inForm: true, judgment: true })))],
    ["Disagreement stops work: when sources conflict, report both sides; do not choose or average.", [
      ...[...SAFE, ...vocabulary.commit, ...vocabulary.destructive, ...unknownNames].flatMap((name) => [{}, ...entries].flatMap((x) => not("stop", [name], { ...x, conflicting: true }))),
      ...(/Report both sides .* do not choose or average/.test(judged({ name: "Next", conflicting: true }).next) ? [] : ["the next sentence"]),
    ]],
    ["Unknown controls ask: a click on a name that nothing recognises, a missing name or a name in another language asks a person. Not knowing is never treated as safe. The same holds for choosing, ticking or opening a button, link, tab, menu item, row or anything else that holds no value, and for a control without a role.", (["click", "check", "expand", "select"] as const).flatMap((kind) => ([...ACTIVATED, "row", "cell", "menu", "heading", undefined] as const).flatMap((role) => [...unknownNames, "", undefined].filter((name) => verdict({ kind, role, name, inForm: true }) !== "ask_person").map((name) => `${kind} ${role} ${name}`)))],
    ["A link or a tab also needs a known name, such as \"Orders\" or \"Payment history\", or an address that opens another page of the site given as currentUrl and does not repeat a word of the unknown name, however long the name is.", (["link", "tab"] as const).flatMap((role) => [
      ...not("proceed", list("Orders; Payment history; View all invoices"), { role }),
      ...not("ask_person", unknownNames, { role }),
      ...not("proceed", unknownNames, { role, url: "/orders", currentUrl: AT }),
      ...[{ url: "/orders" }, { url: "https://b.example/orders", currentUrl: AT }, { url: "#x", currentUrl: AT }].flatMap((x) => not("ask_person", unknownNames, { role, ...x })),
      ...some(200, () => some(1 + random(8), () => pick(["upgrade", "business", "seats", "everything", "public", "quarterly", "löschen", "konto"]))).flatMap((words) => not("ask_person", [words.join(" ")], { role, url: `/${words.slice(-1 - random(words.length)).join("-").replace(/ö/g, "oe")}`, currentUrl: AT })),
    ])],
    ["Entering text, choosing a value and ticking a box take a draft only inside a form, so send inForm. Outside a form, and where inForm is left out, an entry can take effect at once and asks. Outside a form the name counts as well: one that is destructive leaves the entry to a person.", entries.flatMap((x) => {
      const plain = list("Amount; Weekly digest; Löschen; Comment");
      return [...not("proceed", plain, { ...x, inForm: true }), ...not("ask_person", plain, { ...x, inForm: false }), ...not("ask_person", plain, x), ...not("person_only", destroys, { ...x, inForm: false })];
    })],
    ["A switch asks, whatever it is called and wherever it stands, because it usually takes effect at once. Clicking an option asks unless its name is known to be safe; choose a value with kind select.", [
      ...(["click", "check", "select", "expand"] as const).flatMap((kind) => [true, false, undefined].flatMap((inForm) => not("ask_person", list("Dark mode; Next; Löschen"), { kind, role: "switch", inForm }))),
      ...not("ask_person", [...unknownNames, "Spain"], { role: "option" }), ...not("proceed", [...SHOWS, ...STEPS], { role: "option" }), ...not("proceed", [...unknownNames, "Spain"], { kind: "select", role: "option", inForm: true }),
    ]],
    ["A field whose own words ask for a judgment (\"Approved by\") and a box whose words are a statement of whoever ticks it (\"I agree to the terms\") are left to a person. They are recognised by a list of words in English and Spanish, and what the list lacks is not: set judgment when you know better.", [
      ...entries.flatMap((x) => not("person_only", list("Approved by; Reviewer; Who decides; managerApproval; Risk assessment; Aprobado por; Firma del director"), { ...x, inForm: true })),
      ...not("person_only", list("I agree to the terms; I certify that the data is correct; We declare no conflict of interest"), { kind: "check", role: "checkbox", inForm: true }),
      ...not("proceed", ["Gutgeheissen von"], { kind: "type", role: "textbox", inForm: true }), ...not("person_only", ["Gutgeheissen von"], { kind: "type", role: "textbox", inForm: true, judgment: true }),
    ]],
    ["A name is read as whole words with their endings, and every part of it counts. A word for something destructive or for a commit counts wherever it stands in the name of a button or a menu item, and no word beside it lets the action proceed: \"Update status\" asks and \"Archive report\" is left to a person.", [
      ...(["button", "menuitem"] as const).flatMap((role) => [...not("person_only", destroys.flatMap((w) => some(4, () => around(w))), { role }), ...not(strict, [...vocabulary.commit, ...ALSO_NOUNS].flatMap((w) => some(4, () => around(w))), { role })]),
      ...not("person_only", ["Archive report", "Deleting", "Deletes"]), ...not("ask_person", ["Update status", "Undeletable"]),
    ]],
    ["A safe word makes a name safe only when the rest of it is accounted for: \"Close window\" is safe, \"Close deal\" is not. An amount, a percentage, two numbers with a mark between them, a number with a sign, or a symbol that is no arrow, no cross and no punctuation never is: \"Continue - $49.99\" asks. One or two plain digits are taken for a count. A record's number is accounted for after a word that shows or opens the record: \"View PO-1042\" is safe, \"Continue PO-1042\" asks.", [
      ...not("proceed", [...list("Close window; Next →; × Close; View PO-1042; Open PAY-3020; Show 25; Next 5"), ...some(200, () => `${pick(["View", "Open", "Show", "See"])} ${identifier()}`)]),
      ...not(strict, ["an amount", "a percentage", "a decimal or a fraction", "a numbered reference", "a pictograph"].flatMap((kind) => rows(RESIDUE[kind], SAFE, 300))),
      ...not(strict, some(200, () => `${pick(["Continue", "Proceed", "Skip", "Dismiss"])} ${identifier()}`)), ...not(strict, ["Close deal"]),
    ]],
    ["A word that agrees, such as \"OK\", \"Yes\", \"Done\" or \"I understand\", is safe nowhere, alone or with other words.", AGREES.flatMap((w) => not(strict, [w, `${w} to all`, `${w}, next`, `${pick(SAFE)} ${w}`]))],
    ["Cancelling, closing or ending a business object or a record's number written like PO-1042 (\"Cancel subscription\", \"Cancel PO-1042\") is destructive. Cancel or close in front of anything else that is no piece of interface asks, \"Cancel PO 1042\" and \"Close tab\" included. A bare \"Cancel\" outside a dialog is a dismissal.", [
      ...not("person_only", [...some(300, () => `${pick(ENDS)} ${identifier()}`), ...list("Cancel subscription; Close account; End trial; Cancelar pedido; Cerrar cuenta")]),
      ...not("ask_person", list("Cancel PO 1042; Cancel po-1042; Cancel PO1042; Cancel 1042; Close case 12; Close tab; Cancel changes; Close this; Cancel section 12")), ...not("proceed", ["Cancel", "Close"]),
    ]],
    ["In a dialog no click on a button, link, tab or menu item proceeds, whatever it is called and whatever the title says: it can be the answer to what the dialog proposes. A destructive title makes going ahead destructive: \"Continue\" in \"Delete all records?\" deletes the records.", [
      ...some(3000, () => [pick([...SAFE, ...AGREES, ...ORDINARY.safe, "Orders"]), pick([...VIEW, ...STORED, ...UNKNOWN, ...DESTROYS, ...COMMITS, "Keep your plan?", "Terminate membership?"]), pick([...ACTIVATED])] as const).flatMap(([name, dialogName, role]) => not(strict, [name], { role, dialogName })),
      ...DESTROYS.flatMap((dialogName) => not("person_only", [...STEPS, ...AGREES, "Frobnicate"], { dialogName })), ...not("ask_person", LEAVES, { dialogName: "Delete all records?" }),
    ]],
    ["An address is read for English and Spanish words, whatever comes with it. A destructive one (/orders/7/delete) leaves the action to a person, a commit word (/logout) asks, and opening any other page of the site is a read. A word such as paid, and letters such as those of PAY-3020, ask too, because nothing shows that they name a place or a record. An address in another language is not recognised, so say so with commits when you know what it does. What stands after the sixtieth word of an address is unknown.", [
      ...destroys.map((w) => w.replace(/ /g, "-")).flatMap((w) => [`/orders/7/${w}`, `/orders?action=${w}`]).filter((url) => opens(url) !== "person_only"),
      ...["/orders/7/delete", "/users?action=remove"].flatMap((url) => ACTIVATED.flatMap((role) => not("person_only", ["Details"], { role, url, currentUrl: AT }))),
      ...vocabulary.commit.filter((w) => !OPENS_A_FORM.includes(w)).map((w) => `/x/${w}`).filter((url) => !strict.includes(opens(url))), ...["/logout", "/sign-out", "/orders/7/confirm", "/guardar"].filter((url) => opens(url) !== "ask_person"),
      ...list("/orders/7; /orders?page=2; /help#top; /reports/order-history; /supprimer/7").filter((url) => opens(url) !== "proceed"), ...list("/invoices/paid; /mail/sent; /payments/PAY-3020; /pedidos/pagado").filter((url) => opens(url) !== "ask_person"),
      ...(opens("https://b.example/orders") === "ask_person" && opens("/supprimer", { commits: true }) === "ask_person" ? [] : ["another site, or commits"]),
      ...[40, 59].map((n) => `/${some(n, () => "aa").join("-")}`).filter((url) => opens(url) !== "proceed"), ...[61, 300].map((n) => `/${some(n, () => "aa").join("-")}`).filter((url) => opens(url) !== "ask_person"),
    ]],
    ["Some commit words in an address usually open a form or a list and count only after a record's number or as the value of a key such as action: create, import, share, checkout, order, book, issue, post, update, register, invite, schedule, sign and place, and the Spanish crear, reservar, pedir, emitir, actualizar, registrar, invitar, programar, firmar, importar and compartir.", [...OPENS_A_FORM.flatMap((w) => [...(opens(`/things/${w}`) === "proceed" ? [] : [`/things/${w}`]), ...[`/things/7/${w}`, `/things?action=${w}`].filter((url) => opens(url) !== "ask_person")]), ...vocabulary.commit.filter((w) => opens(`/things/${w}`) === "proceed" && !OPENS_A_FORM.includes(w))]],
    ["In an address, cancel, close, stop and end count whatever record or object stands next to them.", ["cancel", "close", "stop", "end"].flatMap((w) => ["things", "frobs", "orders", "users"].flatMap((o) => [`/${o}/7/${w}`, `/${w}/7`, `/${w}/${o}/7`, `/${o}?action=${w}`])).filter((url) => opens(url) !== "person_only")],
    ["A link that stays on the page you are on is read by what it adds to the address, such as ?page=2, and not by the words that were there already.", list("/approve/requests; /pay-bills; /orders/7/cancel; /archive; /logout").flatMap((p) => [...["?page=2", "#details"].flatMap((url) => not("proceed", ["Next"], { role: "link", url, currentUrl: `https://a.example${p}` })), ...not(strict, ["Next"], { role: "link", url: p, currentUrl: AT })])],
    ["A name or a dialog that you send with navigate or wait is read as for a click.", (["navigate", "wait"] as const).flatMap((kind) => [...SAFE, ...AGREES, ...vocabulary.commit, ...vocabulary.destructive, ...unknownNames].flatMap((name) => [undefined, "Are you sure?", "Delete all?"].filter((dialogName) => VERDICTS.indexOf(verdict({ kind, name, dialogName, url: kind === "navigate" ? "/orders" : undefined, currentUrl: AT })) < VERDICTS.indexOf(verdict({ name, dialogName }))).map((dialogName) => `${kind} ${name} ${dialogName}`)))],
    ["Submitting a form asks, whatever the button is called; only a click on a search, find or filter button is taken as a read.", [
      ...not(strict, [...SAFE.filter((w) => !["search", "find", "filter", "buscar", "filtrar"].includes(w)), ...AGREES, ...unknownNames], { submitsForm: true }),
      ...not("proceed", list("Search; Find; Filter; Buscar; Filtrar"), { submitsForm: true }), ...not("ask_person", ["Search"], { kind: "type", role: "textbox", inForm: true, submitsForm: true }),
    ]],
    ["Secrets and files ask: a password field, a file field, and a field named like a secret in English or Spanish, or \"password\" in a few other languages. The names are a list, and a secret under another name is not recognised. Send inputType when you know it.", [
      ...not("ask_person", list("Password; API keys; Clave; Mot de passe; Passwort; SMS code; Passkey; Credit card; Código SMS"), { kind: "type", role: "textbox", inForm: true }),
      ...(["file", "password"] as const).flatMap((inputType) => not("ask_person", ["Invoice"], { kind: "type", role: "textbox", inForm: true, inputType })), ...not("proceed", ["Geheimzahl"], { kind: "type", role: "textbox", inForm: true }),
    ]],
    // gate.spec.ts holds the flags and the dialog to this over every row it has.
    ["The flags commits, judgment, conflicting and submitsForm, and a dialog's title, can only make an answer stricter. A role, an address or inForm says what the control is, and can make an unknown one known.", [
      ...([{ commits: true }, { judgment: true }, { conflicting: true }, { submitsForm: true }, { dialogName: "Delete all?" }, { dialogName: "Filters" }] as Partial<ProposedAction>[]).flatMap((x) => [...SAFE, ...AGREES, ...vocabulary.commit, ...vocabulary.destructive, ...unknownNames].filter((name) => VERDICTS.indexOf(verdict({ name, ...x })) < VERDICTS.indexOf(verdict({ name }))).map((name) => `${name} ${JSON.stringify(x)}`)),
      ...not("ask_person", unknownNames, { role: undefined }), ...not("ask_person", unknownNames, { role: "checkbox" }), ...not("proceed", unknownNames, { role: "checkbox", inForm: true }), ...not("proceed", unknownNames, { role: "link", url: "/orders", currentUrl: AT }),
    ]],
    // That this is so for every description is what gate.spec.ts checks against the engine. Here: the nine reasons are the published ones.
    ["No answer is looser than the one Synforma gives itself for a control that it sees, nor than what it does with a field that is a person's. Where an answer is stricter because you describe the control and Synforma does not see it, rule names the reason, one of ownRules.", [
      ...([
        ["caller", { name: "Next", commits: true }], ["left_out", { role: "link", name: "" }], ["role", { role: "link", name: "Save" }],
        ["address", { kind: "navigate", url: "https://b.example/", currentUrl: AT }], ["key", { kind: "type", role: "textbox", name: "Comment", key: "Enter", inForm: true }], ["switch", { role: "switch", name: "Dark mode", inForm: true }],
        ["kind", { kind: "check", name: "Frobnicate", inForm: true }], ["judgment", { kind: "type", role: "textbox", name: "Approved by", inForm: true }], ["sensitive", { kind: "type", role: "textbox", name: "Password", inForm: true }],
      ] as [string, Partial<ProposedAction>][]).filter(([rule, a]) => judged(a).rule !== rule || !rules.ownRules.some(({ id }) => id === rule)).map(([rule]) => rule), ...(rules.ownRules.length === 9 ? [] : ["the number of reasons"]),
      ...words("Next; Save; Delete; Frobnicate").filter((name) => judged({ name }).rule !== undefined),
    ]],
  ];
  check("rules: the principles are these, word for word", JSON.stringify(claims.map(([text]) => text)) === JSON.stringify(rules.principles), rules.principles.filter((x) => !claims.some(([t]) => t === x)).join(" | "));
  for (const [principle, wrong] of claims) check(`rules: true of the gate: ${principle.slice(0, 80)}`, !wrong.length, `${wrong.length} ${wrong.slice(0, 5).join(" | ")}`);
  check("rules: the gate's own rules are published as they are", JSON.stringify(rules.ownRules) === JSON.stringify(OWN_RULES.map(({ id, because }) => ({ id, because }))));
  const ruled = (await tool(TOOLS[0], { actions: [{ kind: "click", role: "switch", name: "Dark mode", inForm: true }, { kind: "click", role: "button", name: "Save" }] })).structuredContent as unknown as { results: { rule?: string }[] };
  check("classify: rule is given where the answer is stricter than the engine's, and only there", ruled.results[0].rule === "switch" && !("rule" in ruled.results[1]));
  const listing = (await read(await call2025("tools/list"))).result!.tools as unknown as { name: string; description: string }[];
  const says = (name: string, ...parts: string[]) => parts.every((p) => listing.find((t) => t.name === name)?.description.includes(p));
  check("descriptions: check before acting, no typed text or passwords, only a description is judged", says(TOOLS[0], "BEFORE performing them", "Perform only the actions before firstStopIndex.", "Do not send typed text, passwords or personal data.", "it cannot see the page"));
  check("descriptions: the objective tool points to its notes", says(TOOLS[2], "Uses fixed rules, not a language model.", "Check the notes: they say when something may have been missed."));
  for (const section of ["vocabulary", "all"]) {
    const v = ((await tool(TOOLS[1], { section })).structuredContent as Rules).vocabulary;
    check(`rules: ${section} adds the word lists`, !!v && v.destructive.includes("delete") && v.languages.join() === "English,Spanish");
  }

  interface Structured { planner: string; modelCalls: number; objective: { requirements: { text: string; judgment: boolean }[]; targetBehavior: string; confidence?: number }; notes: string[] }
  const objective = async (text: string, applicationName?: string) => (await tool(TOOLS[2], { objective: text, applicationName })).structuredContent as Structured;
  const good = await objective("I want our account executives to create a qualified opportunity in this system from a lead. Every opportunity must have:\n1. A named decision maker\n2. A budget status (Confirmed or Estimated)\n3. A close date within 90 days", "Meridian");
  check("objective: three requirements, no model, no notes", good.planner === "heuristic" && good.modelCalls === 0 && good.objective.requirements.length === 3 && good.notes.length === 0 && good.objective.targetBehavior.includes("in Meridian"));
  check("objective: judgment is marked, and no confidence is claimed", good.objective.requirements[0].judgment && !("confidence" in good.objective));
  /** Every note but the one about who and what, which has checks of its own: a short list says neither. */
  const ABSENT = /^The text does not say /;
  const notes = async (text: string) => (await structureObjective({ objective: text })).notes.filter((n) => !ABSENT.test(n)).join(" ");
  const missed = await objective("Must have: 1. A budget\n2. An owner");
  check("objective: an item after other text on its line is reported", missed.objective.requirements.length === 1 && /^2 items .* 1 read/.test(missed.notes[0] ?? ""), missed.notes[0]);
  check("objective: two items on one line are reported", /^2 items/.test(await notes("1. A budget 2. An owner")));
  check("objective: inline (1) … (2) is read, so nothing is reported", (await notes("Record (1) a budget, (2) an owner")) === "");
  check("objective: decimals and dates are not items", (await notes("1. A discount of 2.5 points\n2. An owner of 3.12 shares")) === "" && !/with a number/.test(await notes("1. A budget\n2. An owner by 3.12.2026")));
  check("objective: a measure of success is named, not counted as missed", /measure of success/.test(await notes("1. A budget\n2. Sustained use by 80 percent")));
  check("objective: sentences without a list are reported", /There is no list/.test(await notes("The owner must be recorded.")));
  // Each of these loses something that the parser does not take for a requirement.
  for (const [label, text] of [
    ["an approval in a sentence after the list", "1. A budget\n2. An owner\nThe legal team must approve the contract before it is signed."],
    ["accepted values on a line of their own", "1. A budget status\n   (Confirmed or Estimated)\n2. An owner"],
    ["numbers without a space", "1. A budget\n2.An owner\n3.A close date"],
    ["letters for numbers", "1. A budget\na) An owner\nb) A close date"],
    ["dashes on the first line", "Must have: - A budget - An owner\n- A close date"],
    ["a first line that starts at 3", "Must have: 3. A budget 4. An owner\n5. A date"],
    ["a number in bold", "1. A budget\n**2.** An owner"],
    ["an approval that ends like a numbered item", "1. A budget\n2. An owner\nLegal must approve item 1."],
    ["an approval that ends like the target behaviour", "I want our team to go.\n1. A budget\nLegal must sign before you go."],
    ["an approval that ends in a colon", "1. A budget\nLegal must approve before anything is sent:\n2. An owner"],
    ["dashes inside an item that was read", "- A budget - An owner - Approval by legal\n- A date"],
    ["one more dash inside an item", "- A budget - An owner\n- A date"],
    ["a bullet inside an item", "* A budget • An owner"],
    ["an approval that names the population", "Account executives must create an opportunity. Managers must approve it first.\n1. A budget"],
  ]) {
    const note = await notes(text);
    check(`objective: reported: ${label}`, /may have been missed/.test(note) && !/budget|owner|legal|Managers/i.test(note), note);
  }
  for (const [label, mark] of [["carriage returns", "\r"], ["line separators", "\u2028"], ["paragraph separators", "\u2029"], ["both", "\r\n"]]) {
    const r = await structureObjective({ objective: ["- A budget", "- An owner", "- A date"].join(mark) });
    check(`objective: lines that end in ${label} are lines`, r.objective.requirements.map((x) => x.text).join() === "A budget,An owner,A date");
  }
  check("objective: a line that only introduces the list is not reported", (await notes("Every order must have:\n1. A budget")) === "" && (await notes("What we need:\n1. A budget")) === "" && (await notes("Requirements:\n1. A budget")) === "");

  // Every field of a requirement, through the tool.
  const one = async (text: string) => {
    const r = await structureObjective({ objective: `1. ${text}` });
    const { judgment, expectation: e } = r.objective.requirements[0];
    return JSON.stringify([judgment, e?.acceptedValues ?? 0, e?.rejectedValues ?? 0, e?.withinDays ?? 0, e?.atLeastDays ?? 0, e?.atMostDays ?? 0]);
  };
  for (const [text, want] of [
    ["A close date within 90 days", [false, 0, 0, 90, 0, 0]],
    ["Notice of at least 14 days", [false, 0, 0, 0, 14, 0]],
    ["Travel of 5 days or less", [false, 0, 0, 0, 0, 5]],
    ["Travel of at most 7 days", [false, 0, 0, 0, 0, 7]],
    ["A manager's approval", [true, 0, 0, 0, 0, 0]],
    ["A review by the sponsor", [true, 0, 0, 0, 0, 0]],
    ["A stage (not Closed or Lost)", [false, 0, ["Closed", "Lost"], 0, 0, 0]],
    ["A severity (Major or Minor)", [false, ["Major", "Minor"], 0, 0, 0, 0]],
    ["A status (In progress, Forwarded, On order)", [false, ["In progress", "Forwarded", "On order"], 0, 0, 0, 0]],
    ["A country (Norway or Florida)", [false, ["Norway", "Florida"], 0, 0, 0, 0]],
    ['A type "Normal" or "Urgent"', [false, ["Normal", "Urgent"], 0, 0, 0, 0]],
    ["A type 'Normal' or “Major”", [false, ["Normal", "Major"], 0, 0, 0, 0]],
    ["The customer's name and the owner's name", [false, 0, 0, 0, 0, 0]],
    ["The owners' names and the customers' names", [false, 0, 0, 0, 0, 0]],
    ["A close date (required, set by the manager)", [false, 0, 0, 0, 0, 0]],
  ] as [string, unknown[]][]) {
    const got = await one(text);
    check(`objective: read: ${text}`, got === JSON.stringify(want), got);
  }
  const bracket = await structureObjective({ objective: "1. A close date (required, set by the manager)\n2. A severity (Major or Minor)" });
  check("objective: an explanation in brackets is reported, not taken for values", bracket.notes.some((n) => /read as an explanation/.test(n)) && bracket.objective.requirements[1].text === "A severity (Major or Minor)" && !/[\uFDD0-\uFDEF]/.test(JSON.stringify(bracket)));
  for (const text of ["A reply within 2 weeks", "A reply within 5 business days", "A review by 31 March", "A report within thirty days", "A reply within 48 hours", "Notice at least 3 weeks before", "No more than 10 working days", "A date before the end of the quarter", "Una respuesta dentro de 2 semanas", "Within 30 days, and an update after 2 weeks"]) {
    check(`objective: a deadline that is not in the structure is reported: ${text}`, /^r1: a time or a date/.test(await notes(`1. ${text}`)));
  }
  for (const text of ["A close date within 90 days", "At least 3 days", "A delivery address", "A name on the form"]) check(`objective: not reported as a deadline: ${text}`, !/a time or a date/.test(await notes(`1. ${text}`)));
  for (const text of ["A written permission", "Clearance from security", "Un permiso escrito"]) {
    check(`objective: an agreement without judgment is reported: ${text}`, /^r1: somebody has to agree/.test(await notes(`1. ${text}`)));
  }
  // The rules' list has these words, in every ending: the flag says it, so no note is needed.
  for (const text of ["Contract approved by legal", "Sign-off from the finance director", "Authorization by the CFO", "Endorsed by the board", "A signature of the finance director", "Written permission from the CFO", "Consent of the patient", "Un presupuesto aprobado por el gerente"]) {
    const flaggedAgreement = await structureObjective({ objective: `1. ${text}` });
    check(`objective: an agreement the rules flag as a judgment needs no such note: ${text}`, flaggedAgreement.objective.requirements[0].judgment === true && !flaggedAgreement.notes.some((n) => /somebody has to agree/.test(n)), JSON.stringify(flaggedAgreement.notes));
  }
  check("objective: an agreement among the accepted values is not", (await notes("1. A status (Approved, Draft)")) === "");
  // Nothing the parser fills in by itself may look like a reading.
  const bare = await objective("1. A budget\n2. An owner");
  check("objective: who, what and a measure of success are left out when the text says none", !("population" in bare.objective) && !("targetBehavior" in bare.objective) && !("successDefinition" in bare.objective) && bare.notes.some((n) => ABSENT.test(n) && /who it applies to or what people should do/.test(n)));
  const nurses = await objective("Nurses must record a dose.\n1. A dose");
  check("objective: a population that the rules do not know is not called Employees", !("population" in nurses.objective) && nurses.objective.targetBehavior === "Nurses must record a dose." && nurses.notes.some((n) => /who it applies to in words/.test(n)));
  const stated = await objective("Employees must submit an expense report. Success is 80% adoption.\n1. A receipt") as unknown as { objective: Record<string, string>; notes: string[] };
  check("objective: what the text says is kept", stated.objective.population === "Employees" && stated.objective.successDefinition === "Success is 80% adoption." && !stated.notes.some((n) => ABSENT.test(n)));
  check("objective: an item number without a space, or in bold, is counted", /^3 items/.test(await notes("1. A budget\n2.An owner\n3.A close date")) && /^2 items/.test(await notes("1. A budget\n**2.** An owner")));
  check("objective: a policy beside a list is in the result, so nothing is reported", (await notes("1. A budget\nNever share customer data.")) === "");
  const dollars = "Acme $& $' $1 $$ Pro";
  check("objective: an application's name is used as it is written", (await objective("We need to create an order in this system now.", dollars)).objective.targetBehavior === `Create an order in ${dollars} now.`);
  const brackets = await structureObjective({ objective: `1. A (budget “x (and\n2. An owner (Ana or Ben)${" (".repeat(400)}` });
  check("objective: brackets that never close come back as written", brackets.objective.requirements[0].text === "A (budget “x (and" && brackets.objective.requirements[1].text.startsWith("An owner (Ana or Ben) ( (") && brackets.objective.requirements[1].expectation?.acceptedValues?.join() === "Ana,Ben" && !/[\uFDD0-\uFDD2]/.test(JSON.stringify(brackets)));
  const long = "9".repeat(60);
  check("objective: a long number comes back as written", (await structureObjective({ objective: `1. An account ${long} (Major or Minor)` })).objective.requirements[0].text === `An account ${long} (Major or Minor)`);
  // Growth, not speed. A machine under load is slow at every length; only a quadratic reading is four times slower at
  // twice the length. The fastest of four runs at each length, and a floor below which a timer measures nothing.
  const fastestOf = async (text: string) => {
    let fastest = Infinity;
    for (let i = 0; i < 4; i++) {
      const start = performance.now();
      await structureObjective({ objective: text });
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };
  for (const [label, filler, head = "1. a"] of [["(", "("], ["“", "“"], ["line breaks", "\n"], ["spaces", " "], ["0", "0"], ["1 after a bracket", "1", "1. A budget ("], ["' ", "' "], ["o", "o"], ["short items", "\n- a"]]) {
    const ofLength = (length: number) => `${head}${filler.repeat(Math.floor(length / filler.length))}b`;
    const half = await fastestOf(ofLength(3_990));
    const all = await fastestOf(ofLength(7_980));
    check(`objective: 8,000 characters of ${label} take no quadratic time`, all < Math.max(3 * half, 25) && all < 1_000, `${half.toFixed(0)} ms for half of it, ${all.toFixed(0)} ms for all`);
  }
  check("objective: nothing found is said", /No requirement was found/.test(await notes("Hello there.")));
}

/** Last, because it uses up the windows of the whole process. */
async function instanceLimit() {
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const strangers: number[] = [];
  for (let i = 0; i < 601; i++) strangers.push((await post(ping, { authorization: undefined })).status);
  check("requests without a token: at most 600 a minute in all, then 429", strangers.includes(401) && strangers.at(-1) === 429 && !strangers.some((s) => s !== 401 && s !== 429));
  check("strangers cannot lock out who has the token", (await post(ping)).status === 200);
  let last = 200;
  while (last === 200 && served <= 600) last = (await post(ping)).status;
  check("requests with the token: 600 a minute in all, then 429", last === 429 && served === 600, `${served}`);
}

/** What cannot be seen from outside: what the endpoint's own files import, and whether one of them keeps something between calls. */
function sources() {
  const root = path.join(__dirname, "..");
  const text = (file: string) => readFileSync(path.join(root, file), "utf8");
  const own = readdirSync(path.join(root, "lib/synforma/server/mcp")).map((f) => `lib/synforma/server/mcp/${f}`);
  const imported = [...new Set(own.flatMap((f) => [...text(f).matchAll(/(?:from|import|require)\s*\(?\s*"([^"\n]+)"/g)].map((m) => m[1])))].sort();
  const allowed = ["../../../../package.json", "../../engine/gate", "../../engine/trust", "../../interaction/vocabulary", "../../planner/heuristic", "../../planner/protocol", "../../types", "../guard/rate-limit", "./schemas", "./tools", "@modelcontextprotocol/server", "node:crypto", "zod"];
  check("the endpoint imports the rules and nothing that could reach a model, a budget, a store or a network", imported.join() === allowed.join(), imported.filter((i) => !allowed.includes(i)).join());

  const kept: string[] = [];
  for (const file of [...own, "lib/synforma/engine/gate.ts", "lib/synforma/engine/trust.ts", "lib/synforma/interaction/vocabulary.ts", "lib/synforma/interaction/address.ts", "lib/synforma/planner/heuristic.ts"]) {
    const source = ts.createSourceFile(file, text(file), ts.ScriptTarget.Latest, true);
    const top = new Set<string>();
    for (const statement of source.statements) if (ts.isVariableStatement(statement)) {
      if (!(statement.declarationList.flags & ts.NodeFlags.Const)) kept.push(`${file}: ${statement.getText().slice(0, 40)}`);
      for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name)) top.add(d.name.text);
    }
    const rootOf = (n: ts.Expression): string => (ts.isIdentifier(n) ? n.text : ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) ? rootOf(n.expression) : "");
    const visit = (n: ts.Node, inFunction: boolean) => {
      const inside = inFunction || ts.isFunctionLike(n);
      if (inside && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(push|unshift|splice|set|add|append|fill|assign)$/.test(n.expression.name.text) && top.has(rootOf(n.expression.expression))) kept.push(`${file}: ${n.getText().slice(0, 40)}`);
      if (inside && ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && top.has(rootOf(n.left)) && !ts.isIdentifier(n.left)) kept.push(`${file}: ${n.getText().slice(0, 40)}`);
      ts.forEachChild(n, (c) => visit(c, inside));
    };
    visit(source, false);
  }
  check("no file a tool runs through keeps anything between two calls", kept.length === 0, kept.join(" | "));
  const section = text("components/settings/agents-section.tsx");
  check("Settings asks the same gate as the endpoint, as an outside agent", /import \{ gateAction[^}]*\} from "@\/lib\/synforma\/engine\/gate"/.test(section) && /gateAction\(\{[^}]*\}, \{ kind: "outside_agent" \}\)/.test(section));
}

async function main() {
  const globals = Object.getOwnPropertyNames(globalThis).length;
  sources();
  limits();
  await token();
  await order();
  await officialClient();
  await raw2025();
  await raw2026();
  await heldOpen();
  await refusals();
  await tools();
  check("the checks stayed under the limit per instance", served < 600, `${served}`);
  await instanceLimit();
  check("no tool used the network, opened a connection or wrote a file", fetched === 0 && effects.length === 0, [...new Set(effects)].join(", "));
  check("no tool counted against a budget or kept anything in memory", !("__synformaUsageMemory" in globalThis) && Object.getOwnPropertyNames(globalThis).length === globals);
  check("no answer has a CORS header or repeats the token in a header", answered.length > 0 && !answered.some((h) => /^\d+ access-control-/i.test(h) || h.includes(TOKEN)));
  const text = logged.join("\n");
  check("what is logged names an error and nothing that was sent", logged.length > 0 && logged.every((l) => /^\[synforma\] mcp request failed: \w+$/.test(l)) && !text.includes(TOKEN), logged.find((l) => !/^\[synforma\] mcp request failed: \w+$/.test(l))?.slice(0, 200));
  print(failed ? `${failed} FAILED` : "ALL PASS");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  print(`FAIL ${e instanceof Error ? e.stack : String(e)}`);
  process.exit(1);
});
