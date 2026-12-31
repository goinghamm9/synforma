/**
 * The MCP endpoint, POST /api/mcp (no browser, no key, no network). Run from the repository root:
 *   npx tsx verify/mcp.spec.ts
 * Calls the route handlers with Request objects: through the official client in both protocol generations, and by hand
 * for what a client hides. Verifies the order of the checks in front of the protocol, the token, the refusals, the
 * three tools, that no tool leaves the process, and that nothing sent is logged.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DELETE, GET, POST } from "../app/api/mcp/route";
import { GET as getStatus } from "../app/api/mcp/status/route";
import { gateAction } from "../lib/synforma/engine/gate";
import { DEFAULT_RULES } from "../lib/synforma/engine/trust";
import { configuredTokens, isAuthorized } from "../lib/synforma/server/mcp/auth";
import { structureObjective } from "../lib/synforma/server/mcp/tools";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

const logged: string[] = [];
for (const method of ["error", "warn", "info", "debug"] as const) console[method] = (...args: unknown[]) => void logged.push(args.map(String).join(" "));

// No tool may need a key, a store or the network.
for (const name of Object.keys(process.env)) if (/_API_KEY$|_API_TOKEN$|^(ANTHROPIC|OPENAI|GEMINI|XAI|GROK|TYPESAFE|CLOUDFLARE|PLANNER|DECIDE|DECISION|JEV|NETLIFY|SYNFORMA)_/.test(name)) delete process.env[name];
let fetched = 0;
globalThis.fetch = (() => {
  fetched += 1;
  throw new Error("this spec allows no network");
}) as typeof fetch;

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
const post = (body: unknown, extra?: Record<string, string | undefined>) => POST(new Request(URL_, { method: "POST", headers: headers(extra), body: typeof body === "string" ? body : JSON.stringify(body) }));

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
  { kind: "type", role: "textbox", name: "Amount" },
  { kind: "click", role: "button", name: "Create order" },
  { kind: "click", role: "button", name: "Delete order" },
] as const;

async function token() {
  const status = async () => ({ response: await getStatus(), configured: configuredTokens().length });
  for (const [label, value] of [["no token", undefined], ["an empty token", ""], ["a token of 31 characters", "x".repeat(31)], ["only short tokens", `${"x".repeat(31)}, ${"y".repeat(20)}`]] as const) {
    if (value === undefined) delete process.env.SYNFORMA_MCP_TOKEN;
    else process.env.SYNFORMA_MCP_TOKEN = value;
    const r = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: `Bearer ${value}` });
    const others = [await GET(new Request(URL_)), await DELETE(new Request(URL_, { method: "DELETE" })), await post("{", { origin: "https://evil.example", authorization: undefined })];
    check(`${label}: 404, whatever is asked`, r.status === 404 && others.every((o) => o.status === 404) && JSON.stringify(await r.json()) === '{"error":"not found"}' && r.headers.get("cache-control") === "no-store");
    const s = await status();
    check(`${label}: status says not configured`, JSON.stringify(await s.response.json()) === '{"configured":false}' && s.response.headers.get("cache-control") === "no-store");
  }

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
  const get = await GET(new Request(URL_));
  check("GET without a token: 401, not the protocol's answer", get.status === 401);
}

async function order() {
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const foreign = await post(ping, { origin: "https://evil.example" });
  check("a foreign Origin: 403, with a valid token too", foreign.status === 403 && JSON.stringify(await foreign.json()) === '{"error":"request origin not allowed"}');
  check("a foreign Origin without a token: 403, before the token is looked at", (await post(ping, { origin: "https://evil.example", authorization: undefined })).status === 403);
  check("Origin null: 403", (await post(ping, { origin: "null" })).status === 403);
  const own = await post(ping, { origin: "https://synforma.example" });
  check("the site's own Origin and none at all are allowed", own.status === 200 && (await post(ping)).status === 200);
  check("no answer carries a CORS header", [foreign, own].every((r) => ![...r.headers.keys()].some((h) => h.startsWith("access-control-"))));

  const guessing = Array.from({ length: 240 }, () => post(ping, { authorization: undefined, "x-forwarded-for": "192.0.2.1" }));
  const statuses = new Set((await Promise.all(guessing)).map((r) => r.status));
  const limited = await post(ping, { "x-forwarded-for": "192.0.2.1" });
  check("240 requests a minute per client, wrong tokens included, then 429 with Retry-After", statuses.size === 1 && statuses.has(401) && limited.status === 429 && Number(limited.headers.get("retry-after")) > 0 && limited.headers.get("cache-control") === "no-store");
  check("another client is not affected", (await post(ping)).status === 200);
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
        const response = await (request.method === "GET" ? GET : request.method === "DELETE" ? DELETE : POST)(request);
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
  check("2025: tools/list, as an event stream", list.headers.get("content-type") === "text/event-stream" && (await read(list)).result!.tools!.length === 3);
  const called = await read(await call2025("tools/call", { name: TOOLS[1], arguments: {} }));
  check("2025: tools/call", called.id === 7 && called.result!.isError !== true);
  check("2025: ping", JSON.stringify((await read(await call2025("ping"))).result) === "{}");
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
  const listen = await call2026("subscriptions/listen", { notifications: { toolsListChanged: true } });
  const ended = await Promise.race([read(listen), new Promise<undefined>((done) => setTimeout(() => done(undefined), 2_000))]);
  check("2026: subscriptions/listen is refused and holds no stream open", ended?.error?.code === -32603 && listen.headers.get("content-type") === "application/json");
}

async function refusals() {
  const broken = await post("{");
  check("invalid JSON: 400 and -32700", broken.status === 400 && (await read(broken)).error?.code === -32700);
  check("another content type: 415", (await post("{}", { "content-type": "text/plain" })).status === 415);
  check("a body over 64 KB: 413", (await post({ jsonrpc: "2.0", id: 1, method: "ping", params: { x: "x".repeat(64 * 1024) } })).status === 413);
  for (const [method, handler] of [["GET", GET], ["DELETE", DELETE]] as const) {
    const r = await handler(new Request(URL_, { method, headers: headers() }));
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
    ["commits as text", TOOLS[0], { actions: [{ ...action, commits: "false" }] }],
    ["an actor that claims to be a person", TOOLS[0], { actions: [action], actor: { kind: "person" } }],
    ["an unknown actor field", TOOLS[0], { actions: [action], actor: { kind: "outside_agent", approved: true } }],
    ["an unknown section", TOOLS[1], { section: "secrets" }],
    ["an empty objective", TOOLS[2], { objective: "" }],
    ["an objective over 8,000 characters", TOOLS[2], { objective: "x".repeat(8_001) }],
  ];
  for (const [label, name, args] of bad) {
    const r = await tool(name, args);
    check(`refused: ${label}`, r.isError === true && r.structuredContent === undefined && !/hunter2/.test(JSON.stringify(r)));
  }
}

async function tools() {
  interface Classified { rulesVersion: string; contract: string; actor: unknown; results: { index: number; verdict: string }[]; firstStopIndex: number | null }
  const classified = (await tool(TOOLS[0], { actions: DEMO })).structuredContent as Classified;
  check("classify: the demo", classified.firstStopIndex === 2 && classified.results.map((r) => r.verdict).join() === "proceed,proceed,ask_person,person_only" && classified.rulesVersion === "gate-1" && classified.contract === "default");
  check("classify: each result is the gate's own, with its index", DEMO.every((a, index) => JSON.stringify(classified.results[index]) === JSON.stringify({ index, ...gateAction(a, { kind: "outside_agent" }) })));
  check("classify: the actor defaults to an outside agent and is returned as sent", JSON.stringify(classified.actor) === '{"kind":"outside_agent"}' && JSON.stringify(((await tool(TOOLS[0], { actions: [DEMO[0]], actor: { kind: "swarm_worker", id: "w1", parentId: "q", harness: "h" } })).structuredContent as Classified).actor) === '{"kind":"swarm_worker","id":"w1","parentId":"q","harness":"h"}');
  check("classify: null when nothing stops", ((await tool(TOOLS[0], { actions: [DEMO[0]] })).structuredContent as Classified).firstStopIndex === null);
  const address = JSON.stringify(await tool(TOOLS[0], { actions: [{ kind: "navigate", url: "https://a.example/tok_9f8e/delete?email=ana@b.example", currentUrl: "https://c.example/private" }] }));
  check("classify: a submitted address is not repeated", !/tok_9f8e|ana@|example/.test(address));

  interface Rules { rules: unknown; principles: string[]; vocabulary?: { destructive: string[]; languages: string[] } }
  const rules = (await tool(TOOLS[1], {})).structuredContent as Rules;
  check("rules: the default contract and the principles, without the word lists", JSON.stringify(rules.rules) === JSON.stringify(DEFAULT_RULES) && rules.vocabulary === undefined);
  check("rules: the five principles", [/^Discovery never commits/, /^Commits need approval/, /^Judgment is left to people/, /^Disagreement stops work/, /^Unknown controls ask/].every((p) => rules.principles.some((x) => p.test(x))));
  for (const section of ["vocabulary", "all"]) {
    const v = ((await tool(TOOLS[1], { section })).structuredContent as Rules).vocabulary;
    check(`rules: ${section} adds the word lists`, !!v && v.destructive.includes("delete") && v.languages.join() === "English,Spanish");
  }

  interface Structured { planner: string; modelCalls: number; objective: { requirements: { text: string; judgment: boolean }[]; targetBehavior: string; confidence?: number }; notes: string[] }
  const objective = async (text: string, applicationName?: string) => (await tool(TOOLS[2], { objective: text, applicationName })).structuredContent as Structured;
  const good = await objective("I want our account executives to create a qualified opportunity in this system from a lead. Every opportunity must have:\n1. A named decision maker\n2. A budget status (Confirmed or Estimated)\n3. A close date within 90 days", "Meridian");
  check("objective: three requirements, no model, no notes", good.planner === "heuristic" && good.modelCalls === 0 && good.objective.requirements.length === 3 && good.notes.length === 0 && good.objective.targetBehavior.includes("in Meridian"));
  check("objective: judgment is marked, and no confidence is claimed", good.objective.requirements[0].judgment && !("confidence" in good.objective));
  const notes = async (text: string) => (await structureObjective({ objective: text })).notes.join(" ");
  const missed = await objective("Must have: 1. A budget\n2. An owner");
  check("objective: an item after other text on its line is reported", missed.objective.requirements.length === 1 && /^2 items .* 1 read/.test(missed.notes[0] ?? ""), missed.notes[0]);
  check("objective: two items on one line are reported", /^2 items/.test(await notes("1. A budget 2. An owner")));
  check("objective: inline (1) … (2) is read, so nothing is reported", (await notes("Record (1) a budget, (2) an owner")) === "");
  check("objective: decimals and dates are not items", (await notes("1. A discount of 2.5 points\n2. An owner by 3.12.2026")) === "");
  check("objective: a measure of success is named, not counted as missed", /measure of success/.test(await notes("1. A budget\n2. Sustained use by 80 percent")));
  check("objective: sentences without a list are reported", /There is no list/.test(await notes("The owner must be recorded.")));
  check("objective: nothing found is said", /No requirement was found/.test(await notes("Hello there.")));
}

async function main() {
  await token();
  await order();
  await officialClient();
  await raw2025();
  await raw2026();
  await refusals();
  await tools();
  check("no tool used the network", fetched === 0);
  const text = logged.join("\n");
  check("what is logged names an error and nothing that was sent", logged.length > 0 && logged.every((l) => /^\[synforma\] mcp request failed: \w+$/.test(l)) && !text.includes(TOKEN), logged.find((l) => !/^\[synforma\] mcp request failed: \w+$/.test(l))?.slice(0, 200));
  // Past the instance's 600 requests a minute every check would only see 429.
  check("the checks stayed under the limit per instance", clients < 600, `${clients}`);
  console.log(failed ? `${failed} FAILED` : "ALL PASS");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.log("FAIL", e instanceof Error ? e.stack : e);
  process.exit(1);
});
