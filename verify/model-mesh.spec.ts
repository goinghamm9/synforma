/**
 * Named endpoints and a model per planner job (no browser, no key, no network beyond a stand-in on 127.0.0.1). Run from synforma/:
 *   npx tsx verify/model-mesh.spec.ts
 * Verifies: which MODEL_ENDPOINTS entries are accepted, and that a warning never holds a value; what an endpoint is sent
 * and that nothing it answers or where it is reaches an error message; that OpenAI and Grok requests are byte for byte
 * what they were; the default order and the pins; the provider cache; the route of each job, and that a wrong one never
 * reaches another provider; the POST handler end to end, rate limit and budget included; what the status reveals.
 * In the browser: which jobs are sent and what kindFor says, provenance of a fallen-back text, the Settings matrix, and
 * the counts of which model did what.
 */
import { POST } from "../app/api/planner/route";
import { GET } from "../app/api/planner/status/route";
import { decide } from "../lib/synforma/engine/adoption";
import { modelActivity, type ModelActivityRow } from "../lib/synforma/engine/model-activity";
import { DO_NOTHING_ID } from "../lib/synforma/science/techniques";
import { PLANNER_JOBS, type PlannerTask } from "../lib/synforma/models/jobs";
import { defaultProvider, providerFor, registeredModels } from "../lib/synforma/models/server/registry";
import { providerForTask, ROUTE_VARIABLES } from "../lib/synforma/models/server/routing";
import { buildModelMatrix } from "../lib/synforma/models/matrix";
import { configuredLlmKind, createPlanner, HeuristicPlanner, plannerKindOf, plannerLabel, plannerVendor, programPlannerKind, RemotePlanner, resolvePlannerKind } from "../lib/synforma/planner";
import { PlannerStatusSchema, type PlannerRequest, type PlannerStatus } from "../lib/synforma/planner/protocol";
import { describePlanner, describeProvider, getProvider } from "../lib/synforma/planner/server";
import { toOutputSchema } from "../lib/synforma/planner/server/anthropic-provider";
import { OpenAICompatibleProvider } from "../lib/synforma/planner/server/openai-compatible-provider";
import { ProviderError, type LLMProvider } from "../lib/synforma/planner/server/provider";
import { getUsageStore } from "../lib/synforma/server/guard/usage-store";
import { TARGET_APPS } from "../lib/synforma/targets";
import type { Intervention, PlannerCallRecord, Program, Run, RunEvent, StruggleSignal } from "../lib/synforma/types";
import seed from "./fixtures/employee-seed.json";
import { completion, startMock } from "./fixtures/openai-compatible-mock";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Start from no configuration at all, then set these. */
function configure(vars: Record<string, string> = {}) {
  for (const name of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|XAI|GROK|PLANNER|MODEL_ENDPOINT)/.test(name)) delete process.env[name];
  Object.assign(process.env, { SYNFORMA_USAGE_STORE: "memory" }, vars);
}

const warnings: string[] = [];
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

/** Every address a request goes to. Nothing but the stand-in may be reached. */
const contacted: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  contacted.push(url);
  if (new URL(url).hostname !== "127.0.0.1") throw new Error("the spec reaches no vendor");
  return realFetch(input, init);
}) as typeof fetch;

const SCHEMA = { type: "object", properties: { ok: { type: "boolean" }, n: { type: "number", minimum: 1 } }, required: ["ok"] };
const ASK = { system: "sys", user: "usr", schema: SCHEMA };
const failure = (p: LLMProvider) => p.generateJSON({ ...ASK, signal: AbortSignal.timeout(5_000) }).then(() => null, (e: unknown) => (e instanceof ProviderError ? e : null));
const names = () => registeredModels().map((m) => m.provider).join(",");

async function endpointEntries() {
  const good = { MODEL_ENDPOINTS: "good", MODEL_ENDPOINT_GOOD_BASE_URL: " https://models.internal.example/v1/ ", MODEL_ENDPOINT_GOOD_MODEL: " meta-llama/Llama-3.3-70B " };
  configure(good);
  check("1 a valid endpoint is registered, values trimmed", same(registeredModels(), [{ provider: "good", model: "meta-llama/Llama-3.3-70B" }]) && warnings.length === 0, JSON.stringify(registeredModels()));
  configure({ ...good, MODEL_ENDPOINTS: "my-box", MODEL_ENDPOINT_MY_BOX_BASE_URL: "http://10.1.2.3:8000/v1", MODEL_ENDPOINT_MY_BOX_MODEL: "m" });
  check("1 a hyphen in the name is an underscore in the variables; http without a key is accepted", names() === "my-box");

  const SECRET = "s3cr3tvalue";
  const base = (url: string, over: Record<string, string> = {}) => ({ MODEL_ENDPOINT_BAD_BASE_URL: url, MODEL_ENDPOINT_BAD_MODEL: "bad-model", ...over });
  const cases: [string, string, Record<string, string>, RegExp][] = [
    ["a name that breaks the pattern", `${SECRET}_Name`, {}, /^\[synforma\] MODEL_ENDPOINTS: entry \d+ is not a valid name; endpoint left out$/],
    ["a name of 25 characters", "a".repeat(25), {}, /entry \d+ is not a valid name/],
    ["a reserved name", "claude", {}, /entry \d+ is a reserved name/],
    ["a missing base URL", "bad", { MODEL_ENDPOINT_BAD_MODEL: "m" }, /MODEL_ENDPOINT_BAD_BASE_URL is not set/],
    ["a missing model", "bad", { MODEL_ENDPOINT_BAD_BASE_URL: `https://${SECRET}.example` }, /MODEL_ENDPOINT_BAD_MODEL is not set/],
    ["an address as the model", "bad", base("https://h.example", { MODEL_ENDPOINT_BAD_MODEL: `https://${SECRET}.example/v1` }), /MODEL_ENDPOINT_BAD_MODEL is not a model id/],
    ["a URL that does not parse", "bad", base(SECRET), /BAD_BASE_URL is not an http or https address/],
    ["another scheme", "bad", base(`file:///${SECRET}`), /BAD_BASE_URL is not an http or https address/],
    ["a URL with credentials", "bad", base(`https://user:${SECRET}@h.example/v1`), /BAD_BASE_URL must hold no user name/],
    ["a URL with a query", "bad", base(`https://h.example/v1?key=${SECRET}`), /BAD_BASE_URL must hold no user name/],
    ["a URL with an empty fragment", "bad", base("https://h.example/v1#"), /BAD_BASE_URL must hold no user name/],
    ["http with a key on another host", "bad", base(`http://${SECRET}.example/v1`, { MODEL_ENDPOINT_BAD_API_KEY: SECRET }), /BAD_BASE_URL must be https, because MODEL_ENDPOINT_BAD_API_KEY is set/],
    ["an unknown structured-output mode", "bad", base("https://h.example", { MODEL_ENDPOINT_BAD_STRUCTURED_OUTPUT: SECRET }), /BAD_STRUCTURED_OUTPUT is neither/],
  ];
  for (const [i, [what, name, vars, wanted]] of cases.entries()) {
    warnings.length = 0;
    // A problem is reported once per process, so each case gets an entry of its own: another position and another name.
    const unique = Object.fromEntries(Object.entries(vars).map(([k, v]) => [k.replace("_BAD_", `_BAD${i}_`), v]));
    configure({ ...good, ...unique, MODEL_ENDPOINTS: `${",".repeat(i)}${name === "bad" ? `bad${i}` : name},good` });
    const first = names();
    names();
    const heard = warnings.map((w) => w.replaceAll(`_BAD${i}_`, "_BAD_"));
    check(`1 ${what} is left out, the other endpoint stays, one warning without a value`, first === "good" && heard.length === 1 && wanted.test(heard[0]) && !heard[0].includes(SECRET), warnings.join(" | "));
  }
  warnings.length = 0;
  configure({ ...good, MODEL_ENDPOINTS: "good, good," });
  check("1 a duplicate is left out, the first stays", names() === "good" && warnings.length === 1 && /entry 2 repeats an earlier name/.test(warnings[0]), warnings.join());
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    configure({ MODEL_ENDPOINTS: "here", MODEL_ENDPOINT_HERE_BASE_URL: `http://${host}:11434/v1`, MODEL_ENDPOINT_HERE_MODEL: "m", MODEL_ENDPOINT_HERE_API_KEY: "local-key" });
    check(`1 http with a key is accepted on ${host}`, names() === "here");
  }
}

async function endpointRequests(mock: Awaited<ReturnType<typeof startMock>>) {
  const local = (over: Record<string, string> = {}) => {
    configure({ MODEL_ENDPOINTS: "local", MODEL_ENDPOINT_LOCAL_BASE_URL: `${mock.baseUrl}/`, MODEL_ENDPOINT_LOCAL_MODEL: "gpt-5-oss", ...over });
    return providerFor({ provider: "local" })!;
  };
  mock.prepare(completion({ ok: true }), completion({ ok: true }), completion({ ok: true }));
  const answer = await local().generateJSON(ASK);
  const plain = mock.requests.at(-1)!;
  check("2 the answer, the reported model and the token counts come back", same(answer, { value: { ok: true }, modelReported: "mock-reported", usage: { inputTokens: 100, outputTokens: 20 } }), JSON.stringify(answer));
  check("2 no key, no authorization header", !("authorization" in plain.headers));
  check("2 an endpoint gets temperature 0.2 and max_tokens although its model id looks like a reasoning model's", plain.body.temperature === 0.2 && plain.body.max_tokens === 8192 && !("reasoning_effort" in plain.body) && !("max_completion_tokens" in plain.body));
  check("2 json_schema is the default, and the system message is untouched", plain.body.response_format.type === "json_schema" && plain.body.messages[0].content === "sys");
  await local({ MODEL_ENDPOINT_LOCAL_API_KEY: "endpoint-key-123456" }).generateJSON(ASK);
  check("2 a key is sent as a bearer token", mock.requests.at(-1)!.headers.authorization === "Bearer endpoint-key-123456");
  await local({ MODEL_ENDPOINT_LOCAL_STRUCTURED_OUTPUT: "json_object" }).generateJSON(ASK);
  const object = mock.requests.at(-1)!.body;
  check("2 json_object: the format is asked for and the structure-only schema is in the system message", same(object.response_format, { type: "json_object" }) && object.messages[0].content.startsWith("sys\n") && object.messages[0].content.endsWith(JSON.stringify(toOutputSchema(SCHEMA))) && object.messages[1].content === "usr", object.messages[0].content);

  const leak = `upstream http://10.9.8.7:8000/v1 said no to endpoint-key-123456`;
  const keyed = () => local({ MODEL_ENDPOINT_LOCAL_API_KEY: "endpoint-key-123456" });
  const failures: [string, Parameters<typeof mock.prepare>[0], string, Partial<ProviderError>][] = [
    ["a 500", { status: 500, body: { error: { message: leak } } }, "local answered HTTP 500", { kind: "transport", status: 500, refusedByVendor: false }],
    ["a 502 in plain text", { status: 502, body: leak }, "local answered HTTP 502", { kind: "transport", refusedByVendor: false }],
    ["a 429", { status: 429, headers: { "retry-after": "30" }, body: { error: leak } }, "local answered HTTP 429", { rateLimited: true, refusedByVendor: true }],
    ["a 401", { status: 401, body: { error: { message: leak } } }, "local rejected the API key (401)", { kind: "auth", status: 401, refusedByVendor: true }],
    ["a 200 that is not JSON", { body: leak }, "local returned no choices", { kind: "output" }],
    ["an answer that is not JSON", { body: { choices: [{ message: { content: leak } }] } }, "the model returned output that is not JSON", { kind: "output" }],
  ];
  for (const [what, reply, message, fields] of failures) {
    mock.prepare(reply);
    const e = await failure(keyed());
    check(`2 ${what} → "${message}" and nothing from upstream`, e?.message === message && Object.entries(fields).every(([k, v]) => e[k as keyof ProviderError] === v), String(e));
  }
  const before = mock.requests.length;
  mock.prepare({ status: 307, headers: { location: `${mock.baseUrl}/chat/completions` } });
  const redirected = await failure(keyed());
  check("2 a redirect is refused, not followed", redirected?.message === "local unreachable" && mock.requests.length === before + 1, String(redirected));
  const gone = await startMock();
  await gone.close();
  const unreachable = await failure(local({ MODEL_ENDPOINT_LOCAL_BASE_URL: gone.baseUrl }));
  check("2 an unreachable endpoint is named without its address", unreachable?.message === "local unreachable" && unreachable.kind === "transport" && !unreachable.refusedByVendor, String(unreachable));
}

/** Captured from the provider as it was before endpoints existed. */
const FORMAT = '"response_format":{"type":"json_schema","json_schema":{"name":"planner_result","schema":{"type":"object","properties":{"ok":{"type":"boolean"},"n":{"type":"number"}},"required":["ok"],"additionalProperties":false}}}';
const BEFORE: [string, string, string, string][] = [
  ["openai", "OpenAI", "https://api.openai.com/v1", `{"model":"gpt-5-mini","messages":[{"role":"system","content":"sys"},{"role":"user","content":"usr"}],${FORMAT},"reasoning_effort":"low","max_completion_tokens":8192}`],
  ["openai", "OpenAI", "https://api.openai.com/v1/", `{"model":"gpt-4.1","messages":[{"role":"system","content":"sys"},{"role":"user","content":"usr"}],${FORMAT},"temperature":0.2,"max_tokens":8192}`],
  ["grok", "xAI", "https://api.x.ai/v1", `{"model":"grok-4-fast-non-reasoning","messages":[{"role":"system","content":"sys"},{"role":"user","content":"usr"}],${FORMAT},"temperature":0.2,"max_tokens":8192}`],
  ["grok", "xAI", "https://api.x.ai/v1", `{"model":"grok-4-fast-reasoning","messages":[{"role":"system","content":"sys"},{"role":"user","content":"usr"}],${FORMAT},"reasoning_effort":"low","max_completion_tokens":8192}`],
];

async function vendorRequests() {
  for (const [name, vendor, baseUrl, body] of BEFORE) {
    const model = (JSON.parse(body) as { model: string }).model;
    let sent: unknown;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent = [url, init.method, init.headers, Object.keys(init), init.body];
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
    }) as unknown as typeof fetch;
    await new OpenAICompatibleProvider({ name, vendor, baseUrl, model, apiKey: "sk-FAKE-1234567890", fetchImpl }).generateJSON(ASK);
    const wanted = [`${baseUrl.replace(/\/$/, "")}/chat/completions`, "POST", { authorization: "Bearer sk-FAKE-1234567890", "content-type": "application/json", accept: "application/json" }, ["method", "headers", "body", "signal"], body];
    check(`3 ${name} ${model}: address, headers, options and body are byte for byte what they were`, same(sent, wanted), JSON.stringify(sent));
  }
  // The same two vendors as the registry builds them, so that no endpoint setting slips in there.
  configure({ OPENAI_API_KEY: "sk-FAKE-1234567890", XAI_API_KEY: "xai-FAKE-1234567890" });
  const inner = globalThis.fetch;
  for (const [provider, body] of [["openai", BEFORE[0][3]], ["grok", BEFORE[2][3]]]) {
    let init: RequestInit | undefined;
    globalThis.fetch = (async (_url: unknown, i?: RequestInit) => { init = i; return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] })); }) as typeof fetch;
    await providerFor({ provider })!.generateJSON(ASK);
    check(`3 ${provider} through the registry: the same body, no redirect option`, init?.body === body && !("redirect" in init!));
  }
  globalThis.fetch = inner;
}

const KEYS = { ANTHROPIC_API_KEY: "sk-ant-FAKE-0001", OPENAI_API_KEY: "sk-openai-FAKE-0002", GEMINI_API_KEY: "gemini-FAKE-0003", XAI_API_KEY: "xai-FAKE-0004" };
const twoEndpoints = (baseUrl: string) => ({ MODEL_ENDPOINTS: "local,gateway", MODEL_ENDPOINT_LOCAL_BASE_URL: baseUrl, MODEL_ENDPOINT_LOCAL_MODEL: "small", MODEL_ENDPOINT_GATEWAY_BASE_URL: baseUrl, MODEL_ENDPOINT_GATEWAY_MODEL: "org/large" });

async function defaults(baseUrl: string) {
  const both = { ...KEYS, ...twoEndpoints(baseUrl) };
  configure(both);
  check("4 the order: Claude, OpenAI, Gemini, Grok, then the endpoints as listed", same(registeredModels(), [
    { provider: "claude", model: "claude-opus-5-6" }, { provider: "openai", model: "gpt-5-mini" }, { provider: "gemini", model: "gemini-2.5-flash" },
    { provider: "grok", model: "grok-4-fast-non-reasoning" }, { provider: "local", model: "small" }, { provider: "gateway", model: "org/large" },
  ]), JSON.stringify(registeredModels()));
  const expected: [string, string][] = [
    ["", '{"configured":true,"provider":"claude","model":"claude-opus-5-6"}'],
    ["Anthropic", '{"configured":true,"provider":"claude","model":"claude-opus-5-6"}'],
    ["openai", '{"configured":true,"provider":"openai","model":"gpt-5-mini"}'],
    ["gemini", '{"configured":true,"provider":"gemini","model":"gemini-2.5-flash"}'],
    ["xai", '{"configured":true,"provider":"grok","model":"grok-4-fast-non-reasoning"}'],
    ["gateway", '{"configured":true,"provider":"gateway","model":"org/large"}'],
    ["mistral", '{"configured":false,"provider":"heuristic"}'],
    ["constructor", '{"configured":false,"provider":"heuristic"}'],
  ];
  for (const [pin, wanted] of expected) {
    configure({ ...both, PLANNER_PROVIDER: pin });
    check(`4 PLANNER_PROVIDER=${pin || "(unset)"} → ${wanted}`, JSON.stringify(describeProvider()) === wanted && getProvider() === defaultProvider(), JSON.stringify(describeProvider()));
  }
  configure({ ...KEYS, OPENAI_API_KEY: "", PLANNER_PROVIDER: "openai" });
  check("4 a pin without its key gives no provider, not another one", getProvider() === null);
  configure();
  check("4 nothing configured → heuristic", JSON.stringify(describeProvider()) === '{"configured":false,"provider":"heuristic"}');
  configure(twoEndpoints(baseUrl));
  check("4 an endpoint alone is the default", describeProvider().provider === "local");

  // The cache: one object per configuration, 32 at most, the oldest dropped first.
  const ref = (model: string) => providerFor({ provider: "local", model })!;
  const first = ref("m0");
  check("4 the cache keeps an entry when others are added", (ref("m1"), ref("m0")) === first && ref("m1") !== first);
  const variants: Record<string, string>[] = [{}, { MODEL_ENDPOINT_LOCAL_BASE_URL: "https://elsewhere.example/v1" }, { MODEL_ENDPOINT_LOCAL_STRUCTURED_OUTPUT: "json_object" }, { MODEL_ENDPOINT_LOCAL_API_KEY: "key-1111" }, { MODEL_ENDPOINT_LOCAL_API_KEY: "key-2222" }, { MODEL_ENDPOINT_LOCAL_API_KEY: "longer-key-2222" }];
  const built = variants.map((v) => (configure({ ...twoEndpoints(baseUrl), ...v }), ref("m0")));
  configure(twoEndpoints(baseUrl));
  check("4 address, structured-output mode, key length and last four characters each make another entry", new Set([...built, providerFor({ provider: "gateway", model: "m0" })]).size === 7 && built[0] === first);
  const filled = Array.from({ length: 32 }, (_, i) => ref(`fill-${i}`));
  check("4 the cache holds 32 entries", filled.every((p, i) => ref(`fill-${i}`) === p));
  check("4 entry 33 dropped the oldest, and only that", (ref("fill-32"), ref("fill-1")) === filled[1] && ref("m0") !== first && ref("fill-0") !== filled[0]);
}

const TASKS = PLANNER_JOBS.map((j) => j.id);
const chosen = (task: PlannerTask) => { const p = providerForTask(task); return p && `${p.name} ${p.model}`; };

async function routes(baseUrl: string) {
  const all = { ...KEYS, ...twoEndpoints(baseUrl) };
  configure({ ...all, PLANNER_PROVIDER: "openai", [ROUTE_VARIABLES.parseObjective]: "Anthropic", [ROUTE_VARIABLES.mapFields]: "GATEWAY/meta-llama/Llama-3.3-70B-Instruct:FP8", [ROUTE_VARIABLES.diagnose]: " Rules " });
  check("5 a different model per job: alias, model id with slashes and its case kept, rules, and the pinned default", same(TASKS.map(chosen), ["claude claude-opus-5-6", "gateway meta-llama/Llama-3.3-70B-Instruct:FP8", null, "openai gpt-5-mini"]), JSON.stringify(TASKS.map(chosen)));
  check("5 getProvider(task) follows the route, getProvider() the default", getProvider("mapFields")?.name === "gateway" && getProvider()?.name === "openai");

  for (const [value, wanted] of [["mistral", /names a provider that is not configured/], ["mistral/large", null], ["local,openai", /is not a valid route/], ["local/", null], ["/small", null], ["local/two words", null], ["local/http://10.0.0.1", null]] as const) {
    warnings.length = 0;
    configure({ ...all, [ROUTE_VARIABLES.mapFields]: value });
    const got = TASKS.map(chosen);
    providerForTask("mapFields");
    // A wrong route warns once per process and reason.
    const spoken = wanted ? warnings.length === 1 && wanted.test(warnings[0]) && warnings[0].includes("PLANNER_ROUTE_MAP_FIELDS") : warnings.length === 0;
    check(`5 route "${value}" leaves its job, and only its job, to the rules`, got[1] === null && got.filter((g) => g === "claude claude-opus-5-6").length === 3 && spoken && !warnings.join().includes(value), JSON.stringify([got, warnings]));
  }
  configure({ ANTHROPIC_API_KEY: KEYS.ANTHROPIC_API_KEY, [ROUTE_VARIABLES.diagnose]: "openai" });
  check("5 a route to a vendor without a key gives the rules, not the vendor that has one", chosen("diagnose") === null && chosen("parseObjective") === "claude claude-opus-5-6");
}

const target = TARGET_APPS[0];
const REQUESTS = {
  parseObjective: { task: "parseObjective", objectiveText: target.objective, appName: target.name },
  mapFields: {
    task: "mapFields",
    parsed: { title: "Set the budget", population: "Sales", targetBehavior: "Set the budget", policyConstraints: [], objectHints: [], entryHints: [], confidence: 0.8, requirements: [{ id: "r1", text: "Set the budget", kind: "field", keywords: ["budget"], judgment: false }], successDefinition: "The budget is set" },
    states: [{ id: "s1", label: "New deal", route: "/deals/new", fields: [{ key: "budget", name: "Budget", role: "textbox" }] }],
  },
} satisfies Record<string, PlannerRequest>;
const MAPPING = { mappings: [{ requirementId: "r1", fieldKey: "budget", stateId: "s1", confidence: 0.9, rationale: "The field has the requirement's name." }], stepModes: [] };

async function post(task: keyof typeof REQUESTS) {
  const res = await POST(new Request("http://localhost/api/planner", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost", "sec-fetch-site": "same-origin" }, body: JSON.stringify(REQUESTS[task]) }));
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
}
const usedToday = async () => (await getUsageStore().read(`planner/${new Date().toISOString().slice(0, 10)}`, new AbortController().signal)) ?? { calls: 0, tokens: 0, estimated: false };

async function handler(mock: Awaited<ReturnType<typeof startMock>>) {
  const config = { ...KEYS, ...twoEndpoints(mock.baseUrl), [ROUTE_VARIABLES.parseObjective]: "gateway", [ROUTE_VARIABLES.mapFields]: "local/org/mapper", [ROUTE_VARIABLES.diagnose]: "rules" };
  configure(config);
  const parsed = await new HeuristicPlanner().parseObjective({ objectiveText: target.objective, appName: target.name });
  const from = mock.requests.length;
  mock.prepare(completion(parsed), completion(MAPPING));
  const one = await post("parseObjective");
  const two = await post("mapFields");
  check("6 parseObjective and mapFields reach different models", same(mock.requests.slice(from).map((r) => r.body.model), ["org/large", "org/mapper"]));
  check("6 each reply names the provider and model that did the job", one.status === 200 && one.body.provider === "gateway" && one.body.model === "org/large" && two.status === 200 && two.body.provider === "local" && two.body.model === "org/mapper" && two.body.modelReported === "mock-reported", `${one.text.slice(-160)} ${two.text}`);

  const before = await usedToday();
  check("6 an endpoint's calls and tokens count toward the daily budget", before.calls === 2 && before.tokens === 240 && !before.estimated, JSON.stringify(before));
  const asked = mock.requests.length;
  mock.prepare({ status: 429, headers: { "retry-after": "30" }, body: { error: { message: "busy at http://10.9.8.7" } } });
  const limited = await post("mapFields");
  check("6 a rate limit at the endpoint → 502 at once, not retried, not counted, nothing from upstream", limited.status === 502 && limited.body.error === "planner provider rate limited" && limited.body.detail === "local answered HTTP 429" && limited.body.attempts === 1 && mock.requests.length === asked + 1 && same(await usedToday(), before), limited.text);
  mock.prepare({ status: 500, body: { error: { message: `failure at ${mock.baseUrl}` } } });
  const broken = await post("mapFields");
  check("6 a 500 at the endpoint → 502 whose text holds no address", broken.status === 502 && broken.body.detail === "local answered HTTP 500" && !/127\.0\.0\.1|http:|failure/.test(broken.text), broken.text);
  mock.prepare(completion({ mappings: "none" }), completion(MAPPING));
  const corrected = await post("mapFields");
  check("6 an endpoint gets the corrective retry too", corrected.status === 200 && corrected.body.attempts === 2 && same(corrected.body.usage, { inputTokens: 200, outputTokens: 40 }), corrected.text);

  configure({ ...config, [ROUTE_VARIABLES.mapFields]: "locale" });
  const [requestsBefore, contactedBefore] = [mock.requests.length, contacted.length];
  const wrong = await post("mapFields");
  check("6 a job with a wrong route → 503, and no provider is contacted", wrong.status === 503 && wrong.body.error === "planner not configured" && mock.requests.length === requestsBefore && contacted.length === contactedBefore, wrong.text);
}

async function status(mock: Awaited<ReturnType<typeof startMock>>) {
  const read = async () => { const text = await (await GET()).text(); return { text, body: PlannerStatusSchema.parse(JSON.parse(text)), raw: JSON.parse(text) as Record<string, unknown> }; };
  const rules = { configured: false, provider: "heuristic" };

  configure();
  check("7 no keys: heuristic, every job without a model, no models", same((await read()).raw, { ...rules, jobs: { parseObjective: rules, mapFields: rules, diagnose: rules, composeAssistance: rules }, models: [] }), (await read()).text);

  const vars = {
    ...KEYS, ...twoEndpoints(mock.baseUrl), MODEL_ENDPOINTS: "local,gateway,broken", MODEL_ENDPOINT_BROKEN_BASE_URL: "https://broken-host.example/v1", MODEL_ENDPOINT_LOCAL_API_KEY: "endpoint-key-123456",
    [ROUTE_VARIABLES.parseObjective]: "local/org/special", [ROUTE_VARIABLES.mapFields]: "claude", [ROUTE_VARIABLES.diagnose]: "rules", [ROUTE_VARIABLES.composeAssistance]: "unknown-vendor/some-model",
  };
  configure(vars);
  const mixed = await read();
  const claude = { configured: true, provider: "claude", model: "claude-opus-5-6" };
  const special = { configured: true, provider: "local", model: "org/special" };
  check("7 mixed routes: the default on top, each job's own model, the rules where a route is wrong", same({ ...mixed.raw, models: undefined }, { ...claude, jobs: { parseObjective: special, mapFields: claude, diagnose: rules, composeAssistance: rules } }), mixed.text);
  check("7 models: the registered ones, then those named only in a route, no duplicates", same(mixed.body.models?.map((m) => `${m.provider} ${m.model}`), ["claude claude-opus-5-6", "openai gpt-5-mini", "gemini gemini-2.5-flash", "grok grok-4-fast-non-reasoning", "local small", "gateway org/large", "local org/special"]), JSON.stringify(mixed.body.models));

  const entries = [mixed.raw, ...Object.values(mixed.raw.jobs as object), ...(mixed.raw.models as object[])] as object[];
  const allowed = (o: object, i: number) => Object.keys(o).every((k) => ["configured", "provider", "model", ...(i === 0 ? ["jobs", "models"] : [])].includes(k));
  check("7 every level holds configured, provider and model only", entries.length === 12 && entries.every(allowed));
  const secrets = [...Object.values(KEYS), "endpoint-key-123456", "3456", mock.baseUrl, "127.0.0.1", String(mock.port), "http", "broken", "unknown-vendor", "some-model", "PLANNER_", "MODEL_ENDPOINT", "_KEY"];
  check("7 no key, address, host, variable name or reason in the text", secrets.every((s) => !mixed.text.includes(s)), secrets.filter((s) => mixed.text.includes(s)).join());

  configure({ ...twoEndpoints(mock.baseUrl), PLANNER_PROVIDER: "claude", [ROUTE_VARIABLES.diagnose]: "gateway" });
  const routed = describePlanner();
  check("7 no default provider: configured, with the first routed job's model on top", routed.configured && routed.provider === "gateway" && routed.model === "org/large" && routed.jobs?.parseObjective?.configured === false);
  configure({ ...KEYS, ...Object.fromEntries(Object.values(ROUTE_VARIABLES).map((v) => [v, "rules"])) });
  const off = describePlanner();
  check("7 a key but every job on rules: not configured, heuristic, no model", same({ ...off, jobs: undefined, models: undefined }, rules) && off.models?.length === 4, JSON.stringify(off));
}

const RULES = { configured: false, provider: "heuristic" };
const LOCAL = { configured: true, provider: "local", model: "org/small" };
const CLAUDE = { configured: true, provider: "claude", model: "claude-opus-5-6" };
const MIXED: PlannerStatus = { ...CLAUDE, jobs: { parseObjective: CLAUDE, mapFields: RULES, diagnose: LOCAL, composeAssistance: LOCAL }, models: [CLAUDE, LOCAL] };
const program = { ...(seed as unknown as { program: Program }).program };
const step = program.workflow!.steps[0];
const signal: StruggleSignal = { id: "sig1", runId: "run1", stepId: step.id, type: "hesitation", magnitude: 1, t: 1, frictionState: "VISUAL_SEARCH", frictionConfidence: 0.95 };
const diagnoseInput = { step, workflow: program.workflow!, requirements: program.parsed!.requirements, signals: [signal] };
const objectiveInput = { objectiveText: target.objective, appName: target.name };

/** The planner route as the browser sees it: every request is noted, `answer` decides the reply. */
async function withRoute<T>(answer: (req: PlannerRequest) => { status?: number; body: unknown }, work: (sent: PlannerRequest["task"][]) => Promise<T>): Promise<T> {
  const inner = globalThis.fetch;
  const sent: PlannerRequest["task"][] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as PlannerRequest;
    sent.push(req.task);
    const { status = 200, body } = answer(req);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  try {
    return await work(sent);
  } finally {
    globalThis.fetch = inner;
  }
}

const DIAGNOSIS = { stepId: step.id, barrier: "opportunity_visibility", confidence: 0.7, evidence: ["The control was not found."], alternatives: [] };

async function browserPlanner() {
  check("8 kinds: the four vendors, the rules, and anything else is an open model", same(["claude", "openai", "gemini", "grok", "heuristic", "none", "local"].map(plannerKindOf), ["claude", "openai", "gemini", "grok", "heuristic", "heuristic", "open"]));
  const own: PlannerStatus = { ...LOCAL };
  check("8 an endpoint as the default resolves to an open model with an honest label", configuredLlmKind(own) === "open" && resolvePlannerKind("auto", own) === "open" && resolvePlannerKind("heuristic", own) === "heuristic" && plannerVendor("open") === "Open model" && plannerLabel("open", own) === "Open model planner · local · org/small" && plannerLabel("open", CLAUDE) === "Open model planner" && plannerLabel("claude", CLAUDE) === "Claude planner · claude-opus-5-6", plannerLabel("open", own));

  await withRoute(({ task }) => (task === "diagnose" ? { body: { result: DIAGNOSIS, provider: "local", model: "org/small", attempts: 1, latencyMs: 5 } } : { status: 502, body: { error: "planner provider error", detail: "local answered HTTP 500", provider: "local", model: "org/small" } }), async (sent) => {
    const planner = createPlanner("claude", MIXED) as RemotePlanner;
    const kinds = () => TASKS.map((t) => planner.kindFor(t));
    check("8 before any call, kindFor gives each job's configured kind", same(kinds(), ["claude", "heuristic", "open", "open"]), JSON.stringify(kinds()));
    const rules = await new HeuristicPlanner().parseObjective(objectiveInput);
    planner.lastError = "an earlier failure";
    const wf = await planner.inferWorkflow({ parsed: rules, states: (seed as unknown as { states: Parameters<RemotePlanner["inferWorkflow"]>[0]["states"] }).states, graph: structuredClone((seed as unknown as { graph: Parameters<RemotePlanner["inferWorkflow"]>[0]["graph"] }).graph), startUrl: program.application.baseUrl });
    check("8 a job on rules: the work is done, no request, no record, lastError untouched", wf.steps.length > 0 && sent.length === 0 && planner.takeCalls().length === 0 && planner.lastError === "an earlier failure");
    const diagnosis = await planner.diagnose(diagnoseInput);
    check("8 after an answer: the kind of the provider that gave it", diagnosis.barrier === "opportunity_visibility" && planner.kindFor("diagnose") === "open" && planner.lastError === null && same(sent, ["diagnose"]));
    await planner.parseObjective(objectiveInput);
    check("8 after a fallback: heuristic, for that job only", same(kinds(), ["heuristic", "heuristic", "open", "open"]) && planner.lastError === "Planner API 502", JSON.stringify([kinds(), planner.lastError]));
  });

  // A failure that names no provider is put down to the one the status gave for the job, not to the overall one.
  await withRoute(() => ({ status: 429, body: { error: "rate limit exceeded" } }), async () => {
    const planner = createPlanner("claude", MIXED);
    await planner.diagnose(diagnoseInput);
    const [record] = planner.takeCalls!();
    check("8 a refusal without a provider is recorded under the job's provider, with no model named", record.provider === "local" && record.model === undefined && record.fallbackReason === "Planner API 429: rate limit exceeded", JSON.stringify(record));
  });

  await withRoute(() => ({ body: { result: DIAGNOSIS } }), async (sent) => {
    for (const [what, planner] of [["an old status", createPlanner("gemini", { configured: true, provider: "gemini" })], ["three arguments", new RemotePlanner("gemini", "/api/planner", 1_000)]] as const) {
      const before = planner.kindFor!("diagnose");
      await planner.diagnose(diagnoseInput);
      check(`8 ${what}, no jobs: every job is sent and labelled with the overall kind`, before === "gemini" && planner.kindFor!("diagnose") === "gemini" && planner.takeCalls!()[0].provider === "gemini" && sent.pop() === "diagnose");
    }
  });
  check("8 a program the rules mapped by route still gets the models of the other jobs", programPlannerKind("heuristic", "auto", MIXED) === "claude" && programPlannerKind("heuristic", "heuristic", MIXED) === "heuristic" && programPlannerKind("heuristic", "auto", CLAUDE) === "heuristic" && programPlannerKind("open", "auto", MIXED) === "open");
}

async function provenance() {
  const compose = (ok: boolean) =>
    withRoute(({ task }) => (task === "diagnose" ? { body: { result: DIAGNOSIS, provider: "claude", model: "claude-opus-5-6" } } : ok ? { body: { result: { title: "Look here", body: "The field is below.", offerAssist: false }, provider: "local", model: "org/small" } } : { status: 502, body: { error: "planner output failed validation" } }), async (sent) => {
      let saved: Intervention | null = null;
      const decision = await decide(signal, { planner: createPlanner("claude", { ...MIXED, jobs: { ...MIXED.jobs, diagnose: CLAUDE } }), program, getSignalsForStep: () => [signal], getInterventionsForStep: () => [], getRuns: () => [], saveHypothesis: () => undefined, saveIntervention: (i) => void (saved = i), preference: "teach_me" });
      return { sent: sent.join(), selected: decision?.selected, by: (saved as Intervention | null)?.generatedBy };
    });
  const [failedCall, answered] = [await compose(false), await compose(true)];
  check("9 a composeAssistance that fell back → generatedBy heuristic, although another model named the barrier", failedCall.selected !== DO_NOTHING_ID && failedCall.sent === "diagnose,composeAssistance" && failedCall.by === "heuristic", JSON.stringify(failedCall));
  check("9 one that was answered → the kind of the model that wrote it", answered.by === "open", JSON.stringify(answered));
}

function matrix() {
  const view = (status: PlannerStatus, preference: "auto" | "heuristic" | "llm" = "auto") => {
    const m = buildModelMatrix(status, preference);
    return [m.columns.map((c) => (c.rules ? "rules" : `${c.provider} ${c.model}`)).join(), ...m.rows.map((r) => r.roles.map((role) => role[0]).join(""))];
  };
  const off = { parseObjective: RULES, mapFields: RULES, diagnose: RULES, composeAssistance: RULES };
  const all = (s: typeof CLAUDE) => ({ parseObjective: s, mapFields: s, diagnose: s, composeAssistance: s });
  const cases: [string, string[], string[]][] = [
    ["no keys: one column, the rules do every job", view({ ...RULES, jobs: off, models: [] }), ["rules", "a", "a", "a", "a"]],
    ["one model: it does every job, the rules take over", view({ ...CLAUDE, jobs: all(CLAUDE), models: [CLAUDE] }), ["rules,claude claude-opus-5-6", "fa", "fa", "fa", "fa"]],
    ["mixed routes", view(MIXED), ["rules,claude claude-opus-5-6,local org/small", "fan", "ann", "fna", "fna"]],
    ["two models of one provider are told apart", view({ ...LOCAL, jobs: { ...all(LOCAL), diagnose: { ...LOCAL, model: "org/large" } }, models: [LOCAL, { ...LOCAL, model: "org/large" }] }), ["rules,local org/small,local org/large", "fan", "fan", "fna", "fan"]],
    ["preference heuristic: the rules everywhere, the models still listed", view(MIXED, "heuristic"), ["rules,claude claude-opus-5-6,local org/small", "ann", "ann", "ann", "ann"]],
    ["an old status: the overall model does every job", view(CLAUDE), ["rules,claude claude-opus-5-6", "fa", "fa", "fa", "fa"]],
    ["no status could be read", view({ configured: false, provider: "none" }), ["rules", "a", "a", "a", "a"]],
    ["models without a job", view({ ...RULES, jobs: off, models: [CLAUDE] }), ["rules,claude claude-opus-5-6", "an", "an", "an", "an"]],
  ];
  for (const [what, got, wanted] of cases) check(`10 matrix, ${what}`, same(got, wanted), JSON.stringify(got));
  check("10 the rows are the four jobs in order", same(buildModelMatrix(MIXED, "auto").rows.map((r) => r.job), TASKS));
}

function activity() {
  const call = (over: Partial<PlannerCallRecord> = {}): PlannerCallRecord => ({ at: 1, task: "mapFields", provider: "local", model: "org/small", latencyMs: 100, attempts: 1, ...over });
  const run = (id: string, actor: Run["actor"], programId = program.id) => ({ id, programId, actor }) as Run;
  const event = (runId: string, data: unknown, type: RunEvent["type"] = "planner_call") => ({ id: "e", runId, t: 1, type, data }) as RunEvent;
  const REJECTED = "Planner API 502: planner output failed validation";
  const planned = {
    ...program,
    plannerCalls: [
      call({ latencyMs: 100, inputTokens: 10, outputTokens: 5, modelReported: "org/small" }),
      call({ latencyMs: 300, attempts: 2, inputTokens: 30, modelReported: "org/small-0801" }),
      call({ latencyMs: 9_000, attempts: 2, inputTokens: 100, fallbackReason: REJECTED }),
      call({ latencyMs: 9_000, fallbackReason: "no answer within 10 s" }),
      call({ task: "parseObjective", provider: "claude", model: "claude-opus-5-6", latencyMs: 7_000, fallbackReason: "Planner API 504: planner timed out" }),
      call({ model: undefined, fallbackReason: "Planner API 429: rate limit exceeded" }),
      { ...call(), latencyMs: "fast" }, { ...call(), task: "writePoem" }, { ...call(), inputTokens: -1 }, null, "text",
    ] as PlannerCallRecord[],
  };
  const runs = [run("h", "human"), run("s", "synthetic"), run("a", "agent"), run("other", "human", "another-program")];
  const events = [
    event("h", call({ task: "diagnose", latencyMs: 50 })), event("s", call({ task: "diagnose", latencyMs: 70 })), event("s", call({ task: "diagnose", latencyMs: 90 })), event("a", call({ task: "diagnose" })),
    event("gone", call({ task: "diagnose" })), event("other", call({ task: "diagnose" })), event("h", { task: "diagnose" }), event("h", undefined), event("h", call(), "note"),
  ];
  const rows = modelActivity(planned, runs, events);
  const row = (source: string, task: string, model: string | undefined = "org/small") => rows.find((r) => r.source === source && r.task === task && r.model === model);
  check("11 rows: sources in order, jobs in order, one per provider and model asked for", same(rows.map((r) => `${r.source} ${r.task} ${r.provider} ${r.model ?? "-"} ${r.calls}`), [
    "planning parseObjective claude claude-opus-5-6 1", "planning mapFields local org/small 4", "planning mapFields local - 1", "human diagnose local org/small 1", "synthetic diagnose local org/small 2", "agent diagnose local org/small 1",
  ]), JSON.stringify(rows.map((r) => [r.source, r.task, r.model, r.calls])));
  const main = row("planning", "mapFields") as ModelActivityRow;
  check("11 answered, asked again, rejected and all fallbacks", same([main.answered, main.askedAgain, main.rejected, main.fellBack], [2, 1, 1, 2]), JSON.stringify(main));
  check("11 the median is over answered calls only, and null without one", main.medianMs === 200 && row("planning", "parseObjective", "claude-opus-5-6")?.medianMs === null && row("synthetic", "diagnose")?.medianMs === 80);
  check("11 tokens: sums of what was reported, null for a side nobody reported", same([main.inputTokens, main.outputTokens, main.callsReportingTokens], [140, 5, 3]) && row("human", "diagnose")?.inputTokens === null && row("human", "diagnose")?.callsReportingTokens === 0);
  check("11 reported model ids: only those that differ from the one asked for", same(main.modelsReported, ["org/small-0801"]));
  check("11 malformed records, an event without its run and another program's run are not counted", rows.reduce((n, r) => n + r.calls, 0) === 10);
  check("11 in every row, answered + fellBack = calls", rows.every((r) => r.answered + r.fellBack === r.calls && r.rejected <= r.fellBack && r.askedAgain <= r.answered));
  check("11 nothing stored → no rows", modelActivity(program, [], []).length === 0 && modelActivity({ ...program, plannerCalls: "x" as unknown as PlannerCallRecord[] }, [], []).length === 0);
}

(async () => {
  const mock = await startMock();
  await endpointEntries();
  await endpointRequests(mock);
  await vendorRequests();
  await defaults(mock.baseUrl);
  await routes(mock.baseUrl);
  await handler(mock);
  await status(mock);
  await browserPlanner();
  await provenance();
  matrix();
  activity();
  check("no request left this machine", contacted.every((url) => new URL(url).hostname === "127.0.0.1"), [...new Set(contacted.map((u) => new URL(u).host))].join(" "));
  await mock.close();
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
