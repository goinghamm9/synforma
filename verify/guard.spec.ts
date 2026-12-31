/**
 * Protection of the model routes (no browser, no key, no network). Run from synforma/:
 *   npx --yes tsx@4 verify/guard.spec.ts
 * Verifies: which request origins are allowed; the per-client and per-instance windows with a given clock; the daily
 * budget under, at and over its limits, at midnight UTC, with estimated tokens, under parallel calls and with a store
 * that fails, hangs or answers out of order; the Netlify Blobs store against a stand-in for its HTTP API; the
 * refusals of POST /api/planner, POST /api/decide and GET /api/decide/status?probe=1 themselves; and that the static
 * build, which moves those routes aside, puts everything back however it ends.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { POST as postPlanner } from "../app/api/planner/route";
import { POST as postDecide } from "../app/api/decide/route";
import { GET as getDecideStatus } from "../app/api/decide/status/route";
import { PROBE_QUESTION } from "../lib/synforma/decisions/server";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import { DailyBudget, limitFromEnv, secondsToMidnightUTC, tokensSpent } from "../lib/synforma/server/guard/budget";
import { refuseForeignOrigin } from "../lib/synforma/server/guard/origin";
import { clientKey, RequestLimiter, SlidingWindow } from "../lib/synforma/server/guard/rate-limit";
import { getUsageStore, MemoryUsageStore, NetlifyBlobsUsageStore, type DailyUsage, type UsageStore } from "../lib/synforma/server/guard/usage-store";
import { TARGET_APPS } from "../lib/synforma/targets";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

const VARIABLES = ["SYNFORMA_CLIENT_IP_HEADER", "NETLIFY", "SYNFORMA_ALLOWED_ORIGINS", "SYNFORMA_USAGE_STORE", "NETLIFY_BLOBS_CONTEXT", "PLANNER_DAILY_TOKEN_LIMIT", "PLANNER_DAILY_CALL_LIMIT", "DECIDE_DAILY_CALL_LIMIT", "PLANNER_PROVIDER", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "OPENAI_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY", "GROK_API_KEY", "DECISION_PROVIDER", "JEV_MODEL", "TYPESAFE_API_KEY", "TYPESAFE_BASE_URL", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];
/** The environment is exactly these variables. */
function env(values: Record<string, string> = {}) {
  for (const name of VARIABLES) delete process.env[name];
  Object.assign(process.env, values);
}

const logged: string[] = [];
console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));

const KEY = "sk-ant-FAKEKEY-abcdefghijklmnopqrstuvwxyz0123456789";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function origins() {
  const allowed = (headers: Record<string, string>, url = "https://app.example/api/planner") => refuseForeignOrigin(new Request(url, { method: "POST", headers })) === null;
  env();
  check("origin: sec-fetch-site same-origin is allowed", allowed({ "sec-fetch-site": "same-origin" }));
  check("origin: same-site, cross-site and none are not same-origin", ["same-site", "cross-site", "none", "same-origin, cross-site"].every((v) => !allowed({ "sec-fetch-site": v })));
  check("origin: an Origin equal to the request's own is allowed", allowed({ origin: "https://app.example" }));
  check("origin: another host, scheme, port or a look-alike is refused", ["https://evil.example", "http://app.example", "https://app.example:8443", "https://app.example.evil.example", "null", "*"].every((origin) => !allowed({ origin })));
  check("origin: no headers at all is refused", !allowed({}));
  check("origin: a Referer is not enough", !allowed({ referer: "https://app.example/demo" }));
  check("origin: the Host header counts, with its port", allowed({ origin: "http://localhost:3101", host: "localhost:3101" }, "http://127.0.0.1:9999/api/planner") && !allowed({ origin: "http://localhost:3102", host: "localhost:3101" }, "http://127.0.0.1:9999/api/planner"));
  const forwarded = { "x-forwarded-proto": "https", "x-forwarded-host": "synforma.example, inner", host: "10.0.0.7:3000" };
  check("origin: behind a proxy the forwarded host and proto count, not the internal address", allowed({ ...forwarded, origin: "https://synforma.example" }, "http://10.0.0.7:3000/api/planner") && !allowed({ ...forwarded, origin: "http://10.0.0.7:3000" }, "http://10.0.0.7:3000/api/planner"));
  check("origin: an unusable forwarded host refuses instead of throwing", !allowed({ "x-forwarded-host": "a b", origin: "https://app.example" }));
  env({ SYNFORMA_ALLOWED_ORIGINS: "https://portal.example, http://intranet:8080 ,*,null" });
  check("origin: a listed origin is allowed, exactly", allowed({ origin: "https://portal.example" }) && allowed({ origin: "http://intranet:8080" }) && !allowed({ origin: "https://sub.portal.example" }) && !allowed({ origin: "http://intranet" }));
  check("origin: * and null in the list allow nothing", !allowed({ origin: "https://evil.example" }) && !allowed({ origin: "null" }) && !allowed({ origin: "*" }));
}

function rateLimits() {
  const w = new SlidingWindow(3, 60_000, 2);
  check("window: the limit is allowed, one more is not", [0, 10_000, 20_000].every((t) => w.take("a", t) === 0) && w.take("a", 30_000) === 30, `retry after ${w.take("a", 30_000)} s`);
  check("window: it slides: a place opens when the oldest request is a minute old", w.take("a", 59_999) === 1 && w.take("a", 60_000) === 0 && w.take("a", 60_001) === 10);
  check("window: another key has its own", w.take("b", 60_001) === 0);
  w.take("a", 60_002);
  w.take("c", 60_003);
  check("window: tracked keys are bounded and the least recently seen goes first", w.trackedKeys === 2 && w.take("a", 60_004) > 0 && w.trackedKeys === 2);

  const key = (h: Record<string, string>) => clientKey(new Headers(h));
  env();
  const both = { "x-nf-client-connection-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2, 3.3.3.3" };
  check("client: off Netlify its header is ignored, and the last forwarded hop counts, not one the caller wrote", key(both) === "3.3.3.3" && key({ "x-forwarded-for": "2.2.2.2" }) === "2.2.2.2");
  check("client: without an address, one shared bucket", key({}) === key({ "x-forwarded-for": "" }) && key({}) === key({ "x-nf-client-connection-ip": "1.1.1.1" }));
  for (const [name, value] of [["NETLIFY_BLOBS_CONTEXT", "e30="], ["NETLIFY", "true"]]) {
    env({ [name]: value });
    check(`client: on Netlify (${name}) its own header is read`, key(both) === "1.1.1.1");
  }
  check("client: on Netlify a request without its header is in the shared bucket, not in one it names itself", key({ "x-forwarded-for": "2.2.2.2" }) === key({}));
  env({ SYNFORMA_CLIENT_IP_HEADER: "Fly-Client-IP" });
  check("client: a configured header is read, and nothing else when it is missing", key({ ...both, "fly-client-ip": "4.4.4.4" }) === "4.4.4.4" && key(both) === key({}));
  env({ SYNFORMA_CLIENT_IP_HEADER: "not a header:" });
  check("client: a configured name that is not a header name does not throw", key(both) === key({}));
  env();
  const spoofed = new RequestLimiter({ perClient: 3, perInstance: 1000 });
  const claim = (own: string, claimed: string) => spoofed.refuse(new Request("https://app.example/", { headers: { "x-forwarded-for": own, "x-nf-client-connection-ip": claimed } }), 0)?.status ?? 200;
  check("limiter: a caller that invents Netlify's header does not escape its window", [1, 2, 3, 4, 5, 6].map((i) => claim("5.5.5.5", `9.0.0.${i}`)).join() === "200,200,200,429,429,429");
  for (let i = 0; i < 3; i++) claim("6.6.6.6", "7.7.7.7");
  check("limiter: nor can it fill somebody else's", claim("7.7.7.7", "7.7.7.7") === 200);
  check("client: an invented long address is cut", key({ "x-forwarded-for": "9".repeat(5_000) }).length === 64);

  const limiter = new RequestLimiter({ perClient: 2, perInstance: 3 });
  const from = (ip: string) => new Request("https://app.example/", { headers: { "x-forwarded-for": ip } });
  const statuses = [limiter.refuse(from("1.1.1.1"), 0), limiter.refuse(from("1.1.1.1"), 1), limiter.refuse(from("1.1.1.1"), 2), limiter.refuse(from("2.2.2.2"), 3), limiter.refuse(from("3.3.3.3"), 4)].map((r) => r?.status ?? 200);
  check("limiter: per client first, then the instance; a refused client does not use the instance's window", statuses.join() === "200,200,429,200,429", statuses.join());
}

/** A store whose calls can be made to fail or hang. */
class TestStore implements UsageStore {
  readonly name = "test";
  readonly records = new Map<string, DailyUsage>();
  reads = 0;
  writes = 0;
  mode: "ok" | "read fails" | "write fails" | "hangs" = "ok";
  async read(key: string) {
    this.reads += 1;
    if (this.mode === "hangs") return new Promise<null>(() => {});
    if (this.mode === "read fails") throw new Error("https://signed.example/?token=SECRET");
    await new Promise((r) => setTimeout(r, 5));
    return this.records.get(key) ?? null;
  }
  /** Milliseconds the next writes take; 5 when used up. */
  delays: number[] = [];
  async write(key: string, usage: DailyUsage) {
    this.writes += 1;
    const delay = this.delays.shift() ?? 5;
    if (this.mode === "write fails") throw new Error("https://signed.example/?token=SECRET");
    await new Promise((r) => setTimeout(r, delay));
    this.records.set(key, usage);
  }
}

async function budgets() {
  const noon = Date.UTC(2026, 11, 31, 12);
  const today = "planner/2026-12-31";
  const make = (limits: { calls?: number; tokens?: number }, store = new TestStore()) => ({ store, budget: new DailyBudget("planner", () => limits, () => store, 60) });

  const { store, budget } = make({ calls: 3, tokens: 1_000 });
  check("budget: an unused day is allowed", (await budget.check(noon)).refusal === null);
  await budget.add({ calls: 1, tokens: 999 }, noon);
  check("budget: under the token limit is allowed", (await budget.check(noon)).refusal === null, JSON.stringify(store.records.get(today)));
  await budget.add({ calls: 1, tokens: 1 }, noon);
  const at = (await budget.check(noon)).refusal;
  check("budget: at the token limit → 429 until midnight UTC", at?.status === 429 && at.error === "daily planner budget reached" && at.retryAfterSeconds === 12 * 3600, JSON.stringify(at));
  await budget.add({ calls: 1, tokens: 5_000, estimated: true }, noon);
  check("budget: over the limit → 429", (await budget.check(noon)).refusal?.status === 429);
  check("budget: the record says that part of it was estimated, and keeps saying so", store.records.get(today)?.estimated === true && (await budget.add({ calls: 1, tokens: 1, estimated: false }, noon)) === null && store.records.get(today)?.estimated === true);
  const midnight = Date.UTC(2027, 0, 1);
  check("budget: still refused one millisecond before 00:00 UTC, allowed at 00:00", (await budget.check(midnight - 1)).refusal?.retryAfterSeconds === 1 && (await budget.check(midnight)).refusal === null);
  check("budget: seconds to midnight UTC", secondsToMidnightUTC(midnight) === 86_400 && secondsToMidnightUTC(midnight - 1_500) === 2);

  const calls = make({ calls: 2 });
  await calls.budget.add({ calls: 2 }, noon);
  check("budget: the call limit alone refuses", (await calls.budget.check(noon)).refusal?.status === 429);
  check("budget: a limit of 0 refuses the first call", (await make({ calls: 0 }).budget.check(noon)).refusal?.status === 429);
  const off = make({});
  off.store.mode = "read fails";
  check("budget: with every limit off the store is not used", (await off.budget.check(noon)).refusal === null && (await off.budget.add({ calls: 1 }, noon)) === null && off.store.reads + off.store.writes === 0);

  const parallel = make({ calls: 100 });
  await Promise.all(Array.from({ length: 10 }, () => parallel.budget.add({ calls: 1, tokens: 7 }, noon)));
  check("budget: parallel updates of one instance all count", (await parallel.budget.check(noon)).refusal === null && parallel.store.records.get(today)?.calls === 10 && parallel.store.records.get(today)?.tokens === 70, JSON.stringify(parallel.store.records.get(today)));
  const cheap = make({ calls: 100 });
  const passes = await Promise.all(Array.from({ length: 5 }, () => cheap.budget.check(noon)));
  await Promise.all(passes.map((p) => (p.refusal ? null : cheap.budget.addTo(p, { calls: 1 }))));
  check("budget: addTo costs no read, counts parallel calls, and a burst shares its second write", cheap.store.reads === 5 && cheap.store.writes === 2 && cheap.store.records.get(today)?.calls === 5, `${cheap.store.writes} writes, ${JSON.stringify(cheap.store.records.get(today))}`);
  const later = await cheap.budget.check(noon);
  if (!later.refusal) await cheap.budget.addTo(later, { calls: 1 });
  check("budget: a call on its own costs one write", cheap.store.writes === 3 && cheap.store.records.get(today)?.calls === 6);

  const uneven = make({ calls: 100 });
  uneven.store.delays = [40, 1, 1];
  const slowFirst = await Promise.all([1, 2, 3].map(() => uneven.budget.add({ calls: 1 }, noon)));
  await new Promise((r) => setTimeout(r, 60));
  check("budget: a slow earlier write does not land after a later one", slowFirst.every((r) => r === null) && uneven.store.records.get(today)?.calls === 3, JSON.stringify(uneven.store.records.get(today)));
  const stuck = make({ calls: 100 });
  stuck.store.delays = [100_000];
  logged.length = 0;
  check("budget: a write that hangs is given up on", (await stuck.budget.add({ calls: 1 }, noon))?.status === 503 && logged.length === 1);
  check("budget: and does not hold up the next one, which carries both", (await stuck.budget.add({ calls: 1 }, noon)) === null && stuck.store.records.get(today)?.calls === 2, JSON.stringify(stuck.store.records.get(today)));
  const twoDays = make({ calls: 100 });
  twoDays.store.delays = [30];
  const lastSecond = Date.UTC(2026, 11, 31, 23, 59, 59);
  await Promise.all([twoDays.budget.add({ calls: 1 }, lastSecond), twoDays.budget.add({ calls: 1 }, lastSecond), twoDays.budget.add({ calls: 1 }, midnight)]);
  check("budget: calls that end around midnight count on their own day", twoDays.store.records.get(today)?.calls === 2 && twoDays.store.records.get("planner/2027-01-01")?.calls === 1, JSON.stringify([...twoDays.store.records]));

  for (const mode of ["read fails", "hangs"] as const) {
    const broken = make({ calls: 5 });
    broken.store.mode = mode;
    logged.length = 0;
    const t0 = Date.now();
    const refusal = (await broken.budget.check(noon)).refusal;
    check(`budget: a store that ${mode === "hangs" ? "does not answer in time" : "cannot be read"} → 503, one log line, no message text`, refusal?.status === 503 && refusal.error === "usage store unavailable" && Date.now() - t0 < 1_000 && logged.length === 1 && !logged[0].includes("SECRET"), logged.join(" | "));
  }
  const unwritable = make({ calls: 5 });
  unwritable.store.mode = "write fails";
  check("budget: a store that cannot be written → 503", (await unwritable.budget.add({ calls: 1 }, noon))?.status === 503);

  check("tokens: reported counts are used as they are", JSON.stringify(tokensSpent({ inputTokens: 10, outputTokens: 5 }, 4_000, 4_000)) === '{"tokens":15,"estimated":false}');
  check("tokens: nothing reported → 4 characters per token, marked", JSON.stringify(tokensSpent(undefined, 401, 40)) === '{"tokens":111,"estimated":true}');
  check("tokens: only the missing side is estimated", JSON.stringify(tokensSpent({ inputTokens: 10 }, 4_000, 40)) === '{"tokens":20,"estimated":true}');

  const limit = (value: string) => {
    process.env.PLANNER_DAILY_CALL_LIMIT = value;
    return limitFromEnv("PLANNER_DAILY_CALL_LIMIT", 600);
  };
  check("limits: a number, off, 0, and the default for anything invalid", limit("25") === 25 && limit(" OFF ") === undefined && limit("0") === 0 && ["", "-1", "1.5", "1e3", "many", "9".repeat(30)].every((v) => limit(v) === 600));
  env();
}

/** Netlify's side of the Blobs protocol, as far as get and set use it. */
function blobsApi() {
  const objects = new Map<string, string>();
  const requests: { method: string; url: string; authorization: string | null }[] = [];
  let status = 0;
  const context = Buffer.from(JSON.stringify({ edgeURL: "https://edge.example", uncachedEdgeURL: "https://uncached.example", siteID: "site-1", token: "BLOBTOKEN", deployID: "d1" })).toString("base64");
  const handle = async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "get").toLowerCase();
    requests.push({ method, url, authorization: new Headers(init?.headers).get("authorization") });
    init?.signal?.throwIfAborted();
    if (status) return new Response("no", { status });
    if (method === "put") {
      objects.set(new URL(url).pathname, String(init?.body));
      return new Response(null, { status: 200 });
    }
    const body = objects.get(new URL(url).pathname);
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body, { status: 200 });
  };
  return { context, objects, requests, handle, fail: (s: number) => void (status = s) };
}

async function blobsStore() {
  const api = blobsApi();
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: RequestInit) => api.handle(String(input), init)) as typeof fetch;
  env({ NETLIFY_BLOBS_CONTEXT: api.context });
  check("store choice: Blobs when the host provides its context", getUsageStore() instanceof NetlifyBlobsUsageStore);
  process.env.SYNFORMA_USAGE_STORE = "memory";
  check("store choice: memory can be pinned", getUsageStore() instanceof MemoryUsageStore && getUsageStore() === getUsageStore());

  const store = new NetlifyBlobsUsageStore();
  const signal = new AbortController().signal;
  check("blobs: a day without a record reads as null", (await store.read("planner/2026-12-31", signal)) === null);
  await store.write("planner/2026-12-31", { calls: 2, tokens: 30, estimated: true }, signal);
  const back = await store.read("planner/2026-12-31", signal);
  check("blobs: a record comes back as written", back?.calls === 2 && back.tokens === 30 && back.estimated === true, JSON.stringify(back));
  check("blobs: every request goes to the strongly consistent address of one site-wide store", api.requests.length === 3 && api.requests.every((r) => r.url.startsWith("https://uncached.example/") && r.url.includes("site:synforma-usage/planner/2026-12-31") && r.authorization === "Bearer BLOBTOKEN"), api.requests[0].url);

  const two = [1, 2].map(() => new DailyBudget("decision", () => ({ calls: 2 }), () => store));
  await two[0].add({ calls: 1 });
  await two[1].add({ calls: 1 });
  check("blobs: a budget holds across two instances", (await two[0].check()).refusal?.status === 429);

  api.objects.set([...api.objects.keys()][0], '{"calls":"many"}');
  check("blobs: a record of another shape is an error, not zero", await store.read("planner/2026-12-31", signal).then(() => false, () => true));

  api.fail(500);
  logged.length = 0;
  const hurried = new DailyBudget("planner", () => ({ calls: 5 }), () => store, 100);
  check("blobs: a failing API → 503 within the timeout, although the client would retry for longer", (await hurried.check()).refusal?.status === 503 && logged.length === 1 && !logged[0].includes("BLOBTOKEN"), logged.join(" | "));

  globalThis.fetch = realFetch;
  env({ SYNFORMA_USAGE_STORE: "netlify-blobs" });
  check("blobs: chosen without a Netlify context → 503, not uncounted calls", (await new DailyBudget("planner", () => ({ calls: 5 })).check()).refusal?.status === 503);
  env();
  check("store choice: memory without a Netlify context", getUsageStore() instanceof MemoryUsageStore);
}

async function routes() {
  const target = TARGET_APPS[0];
  const good = await new HeuristicPlanner().parseObjective({ objectiveText: target.objective, appName: target.name });
  let vendorCalls: string[] = [];
  let withUsage = true;
  let vendorStatus = 200;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input);
    vendorCalls.push(url);
    if (url.startsWith("https://api.anthropic.com/") && vendorStatus !== 200) return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }), { status: vendorStatus, headers: { "content-type": "application/json", "retry-after": "30" } });
    if (url.startsWith("https://api.anthropic.com/")) {
      return json(200, { id: "msg_1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: JSON.stringify(good), citations: null }], stop_reason: "end_turn", stop_sequence: null, ...(withUsage ? { usage: { input_tokens: 1000, output_tokens: 200 } } : {}) });
    }
    return json(200, { model: "jev-1", answers: { field: { type: "choice", choice: "f1", confidence: 0.8, probabilities: { f1: 0.93, f2: 0.03, f3: 0.02, none_of_these: 0.02 } } } });
  }) as typeof fetch;

  let client = 0;
  const request = (path: string, body?: unknown, headers: Record<string, string> = { origin: "https://app.example" }) =>
    new Request(`https://app.example${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${(client += 1)}`, ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const read = async (res: Response) => ({ status: res.status, headers: res.headers, text: await res.clone().text(), body: (await res.json()) as Record<string, unknown> & { probe?: { ok: boolean } } });
  const objective = { task: "parseObjective", objectiveText: target.objective, appName: target.name };
  const question = { state: PROBE_QUESTION.state, questions: PROBE_QUESTION.questions };
  const planner = async (headers?: Record<string, string>, body: unknown = objective) => read(await postPlanner(request("/api/planner", body, headers)));
  const decide = async (headers?: Record<string, string>, body: unknown = question) => read(await postDecide(request("/api/decide", body, headers)));
  const status = async (query: string, headers?: Record<string, string>) => read(await getDecideStatus(request(`/api/decide/status${query}`, undefined, headers)));
  const totals = async (name: string) => getUsageStore().read(`${name}/${new Date().toISOString().slice(0, 10)}`, new AbortController().signal);
  const keys = { ANTHROPIC_API_KEY: KEY, TYPESAFE_API_KEY: KEY };

  env(keys);
  for (const [name, post] of [["planner", planner], ["decide", decide]] as const) {
    const foreign = await post({ origin: "https://evil.example" });
    check(`/api/${name}: a foreign origin → 403, its name not repeated, no CORS header`, foreign.status === 403 && !foreign.text.includes("evil") && ![...foreign.headers.keys()].some((h) => h.startsWith("access-control")), foreign.text);
    check(`/api/${name}: no browser headers → 403, before the body is looked at`, (await post({}, "{not json")).status === 403);
  }
  check("status?probe=1: a foreign origin → 403", (await status("?probe=1", {})).status === 403);
  check("no refused request reached a vendor", vendorCalls.length === 0, String(vendorCalls.length));
  const plain = await status("", {});
  check("plain status stays open and unchanged", plain.status === 200 && Object.keys(plain.body).sort().join() === "configured,model,provider,via", plain.text);

  const answered = await planner({ "sec-fetch-site": "same-origin" });
  const counted = await totals("planner");
  check("/api/planner: a same-origin call is answered and its reported tokens are counted", answered.status === 200 && counted?.calls === 1 && counted.tokens === 1200 && counted.estimated === false, JSON.stringify(counted));
  withUsage = false;
  const unreported = await planner();
  const after = await totals("planner");
  check("/api/planner: tokens the vendor does not report are estimated and marked; the reply does not claim them", unreported.status === 200 && unreported.body.usage === undefined && after?.calls === 2 && after.tokens > 1300 && after.estimated === true, JSON.stringify(after));
  const decided = await decide();
  check("/api/decide: a call is answered and counted", decided.status === 200 && (await totals("decision"))?.calls === 1, decided.text);

  vendorStatus = 429;
  const t0 = Date.now();
  const limited = await planner();
  const uncharged = await totals("planner");
  check("/api/planner: a vendor's 429 is answered at once as a rate limit, whatever its Retry-After", limited.status === 502 && limited.body.error === "planner provider rate limited" && limited.body.attempts === 1 && Date.now() - t0 < 2_000, `${Date.now() - t0} ms ${limited.text}`);
  check("/api/planner: and charges nothing to the budget", JSON.stringify(uncharged) === JSON.stringify(after), JSON.stringify(uncharged));
  vendorStatus = 200;

  vendorCalls = [];
  env({ ...keys, PLANNER_DAILY_CALL_LIMIT: "2", DECIDE_DAILY_CALL_LIMIT: "1" });
  const spentPlanner = await planner();
  const wait = Number(spentPlanner.headers.get("retry-after"));
  check("/api/planner: budget used up → 429 naming it, with Retry-After", spentPlanner.status === 429 && spentPlanner.body.error === "daily planner budget reached" && spentPlanner.body.retryAfterSeconds === wait && wait > 0 && wait <= 86_400, spentPlanner.text);
  env({ ...keys, PLANNER_DAILY_TOKEN_LIMIT: "200" });
  check("/api/planner: the token budget refuses as well", (await planner()).status === 429);
  env({ ...keys, DECIDE_DAILY_CALL_LIMIT: "1" });
  const spentDecide = await decide();
  check("/api/decide: budget used up → 429 naming it, with Retry-After", spentDecide.status === 429 && spentDecide.body.error === "daily decision budget reached" && Number(spentDecide.headers.get("retry-after")) > 0, spentDecide.text);
  check("status?probe=1: budget used up → 429", (await status("?probe=1")).status === 429);
  check("an invalid body is still a 400 when the budget is used up", (await decide(undefined, "{not json")).status === 400);

  env({ ...keys, SYNFORMA_USAGE_STORE: "netlify-blobs" });
  const noStore = [await planner(), await decide(), await status("?probe=1")];
  check("a failing store → 503 on all three", noStore.every((r) => r.status === 503 && r.body.error === "usage store unavailable" && !r.text.includes("FAKEKEY")), noStore.map((r) => r.text).join(" "));
  check("no request over budget or without a store reached a vendor", vendorCalls.length === 0, String(vendorCalls.length));
  env();
  const none = [await planner(), await decide()];
  check("without a provider the answer is the old 503 and no budget is read", none[0].body.error === "planner not configured" && none[1].body.error === "decision model not configured");
  const unprobed = await status("?probe=1");
  check("status?probe=1 without a provider still says why", unprobed.status === 200 && unprobed.body.probe?.ok === false);

  // The store can be read and not written: the call is paid for all the same, so it must not be repeated.
  env(keys);
  const memory = getUsageStore();
  const realWrite = memory.write;
  memory.write = async () => {
    throw new Error("read-only");
  };
  // Another route name, so that this outcome is not the one the checks below find.
  process.env.JEV_MODEL = "jev-readonly";
  const unwritable: number[] = [];
  for (let i = 0; i < 5; i++) unwritable.push((await status("?probe=1")).status);
  check("status?probe=1: a call that could not be counted is refused, and not made again within the minute", unwritable.every((s) => s === 503) && vendorCalls.length === 1, `${unwritable.join()}; ${vendorCalls.length} vendor call(s)`);
  memory.write = realWrite;
  vendorCalls = [];

  env(keys);
  const before = (await totals("decision"))?.calls ?? 0;
  const probes = await Promise.all([status("?probe=1"), status("?probe=1")]);
  const again = await status("?probe=1");
  check("status?probe=1: one paid call a minute, counted once and shared; the one that could not be stored before is stored with it", [...probes, again].every((p) => p.status === 200 && p.body.probe?.ok === true) && vendorCalls.length === 1 && (await totals("decision"))?.calls === before + 2, `${vendorCalls.length} vendor call(s)`);

  // Last, because the route's windows stay full afterwards.
  const probed: number[] = [];
  for (let i = 0; i < 12; i++) probed.push((await status("?probe=1", { origin: "https://app.example", "x-forwarded-for": "8.8.8.8" })).status);
  check("status?probe=1: one client that keeps asking → 429", probed.slice(0, 10).every((s) => s === 200) && probed.slice(10).every((s) => s === 429), probed.join());
  check("plain status has no rate limit", (await status("", { "x-forwarded-for": "8.8.8.8" })).status === 200);
  const flood: number[] = [];
  for (let i = 0; i < 500 && flood.at(-1) !== 429; i++) flood.push((await decide({ origin: "https://app.example", "x-forwarded-for": "9.9.9.9" }, "{not json")).status);
  check("/api/decide: one client that keeps asking → 429", flood.at(-1) === 429, `after ${flood.length - 1} requests`);
  check("/api/decide: another client is still served", (await decide(undefined, "{not json")).status === 400);
}

/** scripts/build-static.sh in a scratch checkout, with stand-ins for the build and for a copy that stops halfway. */
function staticBuild() {
  const root = mkdtempSync(path.join(tmpdir(), "synforma-static-"));
  const bin = path.join(root, "bin");
  const command = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  const reset = () => {
    for (const dir of ["app", "verify", ".verify", "bin", "scripts"]) rmSync(path.join(root, dir), { recursive: true, force: true });
    for (const dir of ["app/api", "verify", "bin", "scripts"]) mkdirSync(path.join(root, dir), { recursive: true });
    cpSync(path.join(__dirname, "..", "scripts", "build-static.sh"), path.join(root, "scripts", "build-static.sh"));
    writeFileSync(path.join(root, "app/api/route.ts"), "route");
    for (const n of [1, 2, 3]) writeFileSync(path.join(root, `verify/${n}.spec.ts`), "x".repeat(1_000));
  };
  const run = () => spawnSync("bash", [path.join(root, "scripts/build-static.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const intact = () => existsSync(path.join(root, "app/api/route.ts")) && [1, 2, 3].every((n) => existsSync(path.join(root, `verify/${n}.spec.ts`)) && readFileSync(path.join(root, `verify/${n}.spec.ts`), "utf8").length === 1_000);
  const leftovers = () => (existsSync(path.join(root, ".verify")) ? readdirSync(path.join(root, ".verify")) : []);

  reset();
  command("npx", "[ ! -e app/api ] && [ ! -e verify ] && [ \"$SYNFORMA_STATIC\" = 1 ]");
  const built = run();
  check("static build: the routes and the specs are away while it runs and back afterwards", built.status === 0 && intact() && leftovers().length === 0, built.stderr);
  reset();
  command("npx", "exit 7");
  check("static build: a build that fails puts them back and keeps its exit code", run().status === 7 && intact() && leftovers().length === 0);
  reset();
  command("npx", "kill -TERM $PPID; sleep 0.2");
  check("static build: one that is terminated does too", run().status !== 0 && intact() && leftovers().length === 0);
  reset();
  command("npx", "exit 0");
  // What mv does across filesystems when the space runs out: part of the copy, the source untouched, exit 1.
  command("mv", 'if [ "$1" = verify ]; then mkdir -p "$2"; head -c 10 verify/1.spec.ts > "$2/1.spec.ts"; exit 1; fi; exec /bin/mv "$@"');
  run();
  check("static build: a move that stops halfway never replaces a complete original", intact());
  reset();
  command("npx", "mkdir verify; echo new > verify/new.spec.ts");
  const recreated = run();
  check("static build: a directory that appeared meanwhile is not removed, and the original is kept and named", existsSync(path.join(root, "verify/new.spec.ts")) && leftovers().length === 1 && existsSync(path.join(root, ".verify", leftovers()[0], "verify/3.spec.ts")) && recreated.stderr.includes(leftovers()[0]), recreated.stderr);
  reset();
  rmSync(path.join(root, "verify"), { recursive: true });
  const missing = run();
  check("static build: with a directory already missing nothing is moved, and the message says where to look", missing.status === 1 && existsSync(path.join(root, "app/api/route.ts")) && missing.stderr.includes("static-stash"), missing.stderr);
  rmSync(root, { recursive: true, force: true });
}

(async () => {
  origins();
  rateLimits();
  await budgets();
  await blobsStore();
  await routes();
  staticBuild();
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
