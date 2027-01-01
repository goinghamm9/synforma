/**
 * Named endpoints and a model per planner job (no browser, no key, no network beyond a stand-in on 127.0.0.1). Run from synforma/:
 *   npx tsx verify/model-mesh.spec.ts
 * Verifies: which MODEL_ENDPOINTS entries are accepted, and that a warning never holds a value; what an endpoint is sent
 * and that nothing it answers or where it is reaches an error message; that OpenAI and Grok requests are byte for byte
 * what they were; the default order and the pins; the provider cache; the route of each job, and that a wrong one never
 * reaches another provider; the POST handler end to end with an endpoint: rate limits, budget, deadline and content
 * checks; what the status reveals; which model ids are shown.
 * In the browser: which jobs are sent and what kindFor says, provenance of a fallen-back text, the Settings matrix, and
 * the counts of which model did what and the label of a plan.
 */
import { POST } from "../app/api/planner/route";
import { GET } from "../app/api/planner/status/route";
import { plannerLabelFor } from "../components/demo/session/helpers";
import { decide } from "../lib/synforma/engine/adoption";
import { mappingCall, modelActivity, type ModelActivityRow } from "../lib/synforma/engine/model-activity";
import { DO_NOTHING_ID } from "../lib/synforma/science/techniques";
import { PLANNER_JOBS, type PlannerTask } from "../lib/synforma/models/jobs";
import { isModelId } from "../lib/synforma/models/server/model-id";
import { defaultProvider, providerFor, registeredModels } from "../lib/synforma/models/server/registry";
import { providerForTask, ROUTE_VARIABLES } from "../lib/synforma/models/server/routing";
import { buildModelMatrix } from "../lib/synforma/models/matrix";
import { REMOTE_DEADLINE_MS, ROUTE_DEADLINE_MS } from "../lib/synforma/planner/deadlines";
import { configuredLlmKind, createPlanner, HeuristicPlanner, plannerKindOf, plannerLabel, plannerVendor, programPlannerKind, RemotePlanner, resolvePlannerKind } from "../lib/synforma/planner";
import { PlannerStatusSchema, type PlannerRequest, type PlannerStatus } from "../lib/synforma/planner/protocol";
import { describePlanner, describeProvider, getProvider } from "../lib/synforma/planner/server";
import { toOutputSchema } from "../lib/synforma/planner/server/anthropic-provider";
import { OpenAICompatibleProvider } from "../lib/synforma/planner/server/openai-compatible-provider";
import { credibleUsage, ProviderError, type LLMProvider } from "../lib/synforma/planner/server/provider";
import { keywordsOf } from "../lib/synforma/interaction/grounding";
import { getUsageStore } from "../lib/synforma/server/guard/usage-store";
import { TARGET_APPS } from "../lib/synforma/targets";
import type { PlannerWait } from "../lib/synforma/planner/types";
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
    ...["anthropic", "openai", "gemini", "grok", "xai", "jev", "heuristic", "rules", "none", "open"].map((name): [string, string, Record<string, string>, RegExp] => [`the reserved name ${name}`, name, {}, /entry \d+ is a reserved name/]),
    ["a name without any variable, which can be a key", SECRET, {}, /^\[synforma\] MODEL_ENDPOINTS: entry \d+ has no _BASE_URL and no _MODEL; endpoint left out$/],
    ["a missing base URL", "bad", { MODEL_ENDPOINT_BAD_MODEL: "m" }, /MODEL_ENDPOINT_BAD_BASE_URL is not set/],
    ["a missing model", "bad", { MODEL_ENDPOINT_BAD_BASE_URL: `https://${SECRET}.example` }, /MODEL_ENDPOINT_BAD_MODEL is not set/],
    ["an address as the model", "bad", base("https://h.example", { MODEL_ENDPOINT_BAD_MODEL: `https://${SECRET}.example/v1` }), /MODEL_ENDPOINT_BAD_MODEL is not a model id/],
    ["credentials and a host as the model", "bad", base("https://h.example", { MODEL_ENDPOINT_BAD_MODEL: `user:${SECRET}@10.1.1.1:8000` }), /MODEL_ENDPOINT_BAD_MODEL is not a model id/],
    ["a URL that does not parse", "bad", base(SECRET), /BAD_BASE_URL is not an http or https address/],
    ["another scheme", "bad", base(`file:///${SECRET}`), /BAD_BASE_URL is not an http or https address/],
    ["a URL with credentials", "bad", base(`https://user:${SECRET}@h.example/v1`), /BAD_BASE_URL must hold no user name/],
    ["a URL with a query", "bad", base(`https://h.example/v1?key=${SECRET}`), /BAD_BASE_URL must hold no user name/],
    ["a URL with an empty fragment", "bad", base("https://h.example/v1#"), /BAD_BASE_URL must hold no user name/],
    ["http with a key on another host", "bad", base(`http://${SECRET}.example/v1`, { MODEL_ENDPOINT_BAD_API_KEY: SECRET }), /BAD_BASE_URL must be https, because MODEL_ENDPOINT_BAD_API_KEY is set/],
    ["http with a key on a private address", "bad", base("http://10.0.0.5:8000/v1", { MODEL_ENDPOINT_BAD_API_KEY: SECRET }), /BAD_BASE_URL must be https/],
    ["its own API key as the model", "bad", base("https://h.example/v1", { MODEL_ENDPOINT_BAD_API_KEY: SECRET, MODEL_ENDPOINT_BAD_MODEL: SECRET }), /BAD_MODEL holds the endpoint's own host or API key/],
    ["its own API key inside the model", "bad", base("https://h.example/v1", { MODEL_ENDPOINT_BAD_API_KEY: SECRET, MODEL_ENDPOINT_BAD_MODEL: `llama-${SECRET.toUpperCase()}` }), /BAD_MODEL holds the endpoint's own/],
    ["its own host as the model", "bad", base(`https://${SECRET}.internal.example/v1`, { MODEL_ENDPOINT_BAD_MODEL: `${SECRET}.internal.example` }), /BAD_MODEL holds the endpoint's own/],
    ["its own one-word host as the model", "bad", base(`http://${SECRET}/v1`, { MODEL_ENDPOINT_BAD_MODEL: SECRET }), /BAD_MODEL holds the endpoint's own/],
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
  configure({ MODEL_ENDPOINTS: "hosted", MODEL_ENDPOINT_HOSTED_BASE_URL: "https://gateway.example/v1", MODEL_ENDPOINT_HOSTED_MODEL: "m", MODEL_ENDPOINT_HOSTED_API_KEY: "hosted-key-1" });
  check("1 https with a key is accepted on another host", names() === "hosted");
  for (const [model, baseUrl, key] of [["qwen/qwen3-32b", "http://qwen:8000/v1", ""], ["ollama/llama3", "http://localhost:11434/v1", "ollama"]]) {
    configure({ MODEL_ENDPOINTS: "here", MODEL_ENDPOINT_HERE_BASE_URL: baseUrl, MODEL_ENDPOINT_HERE_MODEL: model, MODEL_ENDPOINT_HERE_API_KEY: key });
    check(`1 an id that shares a word with its host or a placeholder key is accepted: ${model}`, registeredModels()[0]?.model === model);
  }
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
  check("2 the answer, the reported model and the token counts come back", same(answer, { value: { ok: true }, modelReported: "mock-reported", usage: { inputTokens: 1000, outputTokens: 200 } }), JSON.stringify(answer));
  check("2 no key, no authorization header", !("authorization" in plain.headers));
  check("2 an endpoint gets temperature 0.2 and max_tokens although its model id looks like a reasoning model's", plain.body.temperature === 0.2 && plain.body.max_tokens === 8192 && !("reasoning_effort" in plain.body) && !("max_completion_tokens" in plain.body));
  check("2 json_schema is the default, and the system message is untouched", plain.body.response_format.type === "json_schema" && plain.body.messages[0].content === "sys");
  await local({ MODEL_ENDPOINT_LOCAL_API_KEY: " endpoint-key-123456 " }).generateJSON(ASK);
  check("2 a key is trimmed and sent as a bearer token", mock.requests.at(-1)!.headers.authorization === "Bearer endpoint-key-123456");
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
    ["a 400", { status: 400, body: { error: { message: leak } } }, "local answered HTTP 400", { status: 400, refusedByVendor: false }],
    ["a 200 that is not JSON", { body: leak }, "local returned no choices", { kind: "output" }],
    ["an answer that is not JSON", { body: { choices: [{ message: { content: leak } }] } }, "the model returned output that is not JSON", { kind: "output" }],
  ];
  for (const [what, reply, message, fields] of failures) {
    mock.prepare(reply);
    const e = await failure(keyed());
    check(`2 ${what} → "${message}" and nothing from upstream`, e?.message === message && Object.entries(fields).every(([k, v]) => e[k as keyof ProviderError] === v), String(e));
  }

  // The model id a server reports is shown in the browser, on the one path where nothing else of its answer is.
  const reports = async (model: unknown, over: Record<string, string> = {}) => (mock.prepare(completion({ ok: true }, { model })), (await local({ MODEL_ENDPOINT_LOCAL_API_KEY: "endpoint-key-123456", ...over }).generateJSON(ASK)).modelReported);
  const host = new URL(mock.baseUrl).hostname;
  for (const model of ["http://10.9.8.7:8000/v1", "10.9.8.7", "gpu-box:8000", "gpu-box:8000/v1", "[fe80::1]:8000", "localhost", "/srv/models/acme/llama.gguf", "./llama.gguf", "models/7B/llama.gguf", "~/llama", "C:\\models\\llama.gguf", "file:/srv/llama", "file:srv/m", "D:models", "%2Fsrv%2Fm", "fe80::1", "fd00:abcd::12:1", "gpu-7.corp.internal:8000?x", "endpoint-key-123456", "llama-ENDPOINT-KEY-123456", `${host}/llama`, "two words", "m".repeat(121), "", 7, null]) {
    const got = await reports(model);
    check(`2 reported as ${JSON.stringify(model).slice(0, 40)}: not passed on`, got === undefined, String(got));
  }
  for (const model of ["llama3.3:70b", "org/Model_v1.5-GGUF:Q4_K_M", "gpt-5-mini-2025-08-07"]) check(`2 reported as "${model}": passed on`, (await reports(model)) === model);
  check("2 the id that was asked for is passed on whatever it looks like", (await reports("/srv/models/llama", { MODEL_ENDPOINT_LOCAL_MODEL: "/srv/models/llama" })) === "/srv/models/llama");
  check("2 a host named in an endpoint's own address is not passed on", (await withFetch(async () => new Response(JSON.stringify({ model: "gpu.internal.example", choices: [{ message: { content: "{}" } }] })), () => local({ MODEL_ENDPOINT_LOCAL_BASE_URL: "http://gpu.internal.example/v1" }).generateJSON(ASK))).modelReported === undefined);
  const answers = (model: string, baseUrl: string) => withFetch(async () => new Response(JSON.stringify({ model, choices: [{ message: { content: "{}" } }] })), async () => (await local({ MODEL_ENDPOINT_LOCAL_BASE_URL: baseUrl }).generateJSON(ASK)).modelReported);
  check("2 an id that only begins like a one-word host is passed on, the host itself is not", (await answers("qwen3-32b", "http://qwen:8000/v1")) === "qwen3-32b" && (await answers("qwen", "http://qwen:8000/v1")) === undefined && (await answers("qwen/llama", "http://qwen:8000/v1")) === undefined);
  const ids = { shown: ["ft:gpt-4o-mini-2024-07-18:acme::7p4lURel", "deadbeef", "abc:8b", "org/name", "llama3.3:70b", "@cf/meta/llama-3.1-8b-instruct", "claude-sonnet@20240620", "anthropic.name-20241022-v1:0", "ai/gemma3:4B@sha256:abc", "/models/llama", "org/model:2024"], refused: ["user:pw@host", "user@gpu.internal.example", "10.0.0.5:8000/v1", "10.0.0.5", "x/10.0.0.5", "gpu-box:8000", "a/gpu-box:8000/v1", "[::1]:80", "localhost:11434", "fe80::1", "::1", "x/fd00:abcd::12:1", "fe80::1%eth0", "2001:db8:0:0:0:0:0:1", "h.example:80?x", "gpu-box:8000#x", "gpu%2Ecorp%2Einternal", "https://h.example/v1", "a b", ""] };
  check("2 what counts as a model id: ordinary ids with / : and @", ids.shown.every(isModelId), ids.shown.filter((id) => !isModelId(id)).join());
  check("2 what does not: hosts, ports, credentials", !ids.refused.some(isModelId), ids.refused.filter(isModelId).join());

  const before = mock.requests.length;
  mock.prepare({ status: 307, headers: { location: `${mock.baseUrl}/chat/completions` } });
  const redirected = await failure(keyed());
  check("2 a redirect is refused, not followed", redirected?.message === "local unreachable" && mock.requests.length === before + 1, String(redirected));
  const gone = await startMock();
  await gone.close();
  const unreachable = await failure(local({ MODEL_ENDPOINT_LOCAL_BASE_URL: gone.baseUrl }));
  check("2 an unreachable endpoint is named without its address", unreachable?.message === "local unreachable" && unreachable.kind === "transport" && !unreachable.refusedByVendor, String(unreachable));
}

/** Run `work` with fetch replaced. */
async function withFetch<T>(answer: (url: string, init?: RequestInit) => Promise<Response>, work: () => Promise<T>): Promise<T> {
  const inner = globalThis.fetch;
  globalThis.fetch = ((url: unknown, init?: RequestInit) => answer(String(url), init)) as typeof fetch;
  try {
    return await work();
  } finally {
    globalThis.fetch = inner;
  }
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

  // The variables the vendors had before the registry.
  const seen = async (vars: Record<string, string>, provider: string) => {
    configure(vars);
    const got = { url: "", authorization: "", body: {} as Record<string, unknown> };
    await withFetch(
      async (url, init) => {
        const headers = new Headers(init?.headers);
        Object.assign(got, { url, authorization: headers.get("authorization") ?? headers.get("x-api-key"), body: JSON.parse(String(init?.body)) });
        return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
      },
      () => failure(providerFor({ provider })!),
    );
    return got;
  };
  const openai = await seen({ OPENAI_API_KEY: "sk-FAKE-1", OPENAI_BASE_URL: "https://proxy.example/v1", OPENAI_MODEL: "own-model" }, "openai");
  check("3 OPENAI_BASE_URL and OPENAI_MODEL are used", openai.url === "https://proxy.example/v1/chat/completions" && openai.body.model === "own-model", openai.url);
  const grok = await seen({ GROK_API_KEY: "xai-FAKE-2", XAI_BASE_URL: "https://proxy.example/xai", GROK_MODEL: "grok-own" }, "grok");
  check("3 GROK_API_KEY, XAI_BASE_URL and GROK_MODEL are used", grok.url === "https://proxy.example/xai/chat/completions" && grok.authorization === "Bearer xai-FAKE-2" && grok.body.model === "grok-own", grok.url);
  const xai = await seen({ XAI_API_KEY: "xai-FAKE-1", GROK_API_KEY: "xai-FAKE-2", XAI_MODEL: "grok-first", GROK_MODEL: "grok-second" }, "grok");
  check("3 XAI_API_KEY and XAI_MODEL come before GROK_API_KEY and GROK_MODEL", xai.authorization === "Bearer xai-FAKE-1" && xai.body.model === "grok-first", `${xai.authorization} ${xai.body.model}`);
  configure({ GEMINI_API_KEY: "gemini-FAKE-1", GEMINI_MODEL: "gemini-own" });
  check("3 GEMINI_MODEL is used", getProvider()?.model === "gemini-own" && !("model" in describeProvider()));
  const claude = await seen({ ANTHROPIC_API_KEY: "sk-ant-FAKE-3", ANTHROPIC_MODEL: "claude-own", ANTHROPIC_FALLBACKS: "off" }, "claude");
  check("3 ANTHROPIC_MODEL and ANTHROPIC_FALLBACKS are used", claude.body.model === "claude-own" && !("fallbacks" in claude.body) && "fallbacks" in (await seen({ ANTHROPIC_API_KEY: "sk-ant-FAKE-3" }, "claude")).body);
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
    ["gateway", '{"configured":true,"provider":"gateway"}'],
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

  configure({ MODEL_ENDPOINTS: "constructor", MODEL_ENDPOINT_CONSTRUCTOR_BASE_URL: baseUrl, MODEL_ENDPOINT_CONSTRUCTOR_MODEL: "m", PLANNER_PROVIDER: "constructor", [ROUTE_VARIABLES.diagnose]: "constructor/n" });
  check("4 an endpoint may have the name of an object's property: pinned and routed like any other", names() === "constructor" && describeProvider().provider === "constructor" && providerForTask("diagnose")?.model === "n");

  // The cache: one object per configuration, 32 at most, the oldest dropped first.
  configure(twoEndpoints(baseUrl));
  const ref = (model: string) => providerFor({ provider: "local", model })!;
  const first = ref("m0");
  check("4 the cache keeps an entry when others are added", (ref("m1"), ref("m0")) === first && ref("m1") !== first);
  const variants: Record<string, string>[] = [{}, { MODEL_ENDPOINT_LOCAL_BASE_URL: "https://elsewhere.example/v1" }, { MODEL_ENDPOINT_LOCAL_STRUCTURED_OUTPUT: "json_object" }, { MODEL_ENDPOINT_LOCAL_API_KEY: "key-1111" }, { MODEL_ENDPOINT_LOCAL_API_KEY: "key-2222" }, { MODEL_ENDPOINT_LOCAL_API_KEY: "longer-key-2222" }, { MODEL_ENDPOINT_LOCAL_API_KEY: "team-a-prod-0001" }, { MODEL_ENDPOINT_LOCAL_API_KEY: "team-b-prod-0001" }];
  const built = variants.map((v) => (configure({ ...twoEndpoints(baseUrl), ...v }), ref("m0")));
  configure(twoEndpoints(baseUrl));
  check("4 address, structured-output mode and any difference in the key each make another entry", new Set([...built, providerFor({ provider: "gateway", model: "m0" })]).size === 9 && built[0] === first);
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

  for (const [value, wanted] of [["mistral", /names a provider that is not configured/], ["mistral/large", null], ["local,openai", /is not a valid route/], ["local/", null], ["/small", null], ["local/two words", null], ["local/http://10.0.0.1", null], ["local/10.0.0.5:8000/v1", null], ["claude/user:pw@h.example", null]] as const) {
    warnings.length = 0;
    configure({ ...all, [ROUTE_VARIABLES.mapFields]: value });
    const got = TASKS.map(chosen);
    providerForTask("mapFields");
    // A wrong route warns once per process and reason.
    const spoken = wanted ? warnings.length === 1 && wanted.test(warnings[0]) && warnings[0].includes("PLANNER_ROUTE_MAP_FIELDS") : warnings.length === 0;
    check(`5 route "${value}" leaves its job, and only its job, to the rules`, got[1] === null && got.filter((g) => g === "claude claude-opus-5-6").length === 3 && spoken && !warnings.join().includes(value), JSON.stringify([got, warnings]));
  }
  configure({ ...all, ANTHROPIC_MODEL: "own", OPENAI_MODEL: "own", GEMINI_MODEL: "own", XAI_MODEL: "own", [ROUTE_VARIABLES.parseObjective]: "claude/claude-routed", [ROUTE_VARIABLES.mapFields]: "openai/gpt-4.1", [ROUTE_VARIABLES.diagnose]: "gemini/gemini-routed", [ROUTE_VARIABLES.composeAssistance]: "xai/grok-routed" });
  check("5 a route's model comes before each vendor's own variable", same(TASKS.map(chosen), ["claude claude-routed", "openai gpt-4.1", "gemini gemini-routed", "grok grok-routed"]), JSON.stringify(TASKS.map(chosen)));
  warnings.length = 0;
  configure({ ...all, MODEL_ENDPOINT_LOCAL_BASE_URL: "https://gpu.internal.example/v1", MODEL_ENDPOINT_LOCAL_API_KEY: "endpoint-key-123456", [ROUTE_VARIABLES.diagnose]: "local/endpoint-key-123456", [ROUTE_VARIABLES.composeAssistance]: "local/gpu.internal.example" });
  check("5 an endpoint's own key or host as the routed model leaves the job to the rules, and is not in the status or a warning", chosen("diagnose") === null && chosen("composeAssistance") === null && !/123456|internal/.test(JSON.stringify(describePlanner()) + warnings.join()) && warnings.length === 2, warnings.join(" | "));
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

async function post(task: keyof typeof REQUESTS, { extra = {}, client }: { extra?: object; client?: string } = {}) {
  const res = await POST(new Request("http://localhost/api/planner", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost", "sec-fetch-site": "same-origin", ...(client ? { "x-forwarded-for": client } : {}) }, body: JSON.stringify({ ...REQUESTS[task], ...extra }) }));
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
  check("6 each reply names the provider that did the job, and the model as the endpoint named it", one.status === 200 && one.body.provider === "gateway" && one.body.modelReported === "mock-reported" && !("model" in one.body) && two.status === 200 && two.body.provider === "local" && !("model" in two.body) && two.body.modelReported === "mock-reported", `${one.text.slice(-160)} ${two.text}`);

  // Fields no model is asked for: the route fills them in for an endpoint as for a vendor, in both ways of asking for JSON.
  const sentFrom = mock.requests.length;
  const withoutKeywords = { ...parsed, requirements: parsed.requirements.map((r) => ({ ...r, keywords: undefined })) };
  mock.prepare(completion(withoutKeywords), completion({ ...MAPPING, mappings: [{ ...MAPPING.mappings[0], rationale: undefined }] }));
  const filled = [await post("parseObjective"), await post("mapFields")];
  configure({ ...config, MODEL_ENDPOINT_GATEWAY_STRUCTURED_OUTPUT: "json_object" });
  mock.prepare(completion(withoutKeywords));
  filled.push(await post("parseObjective"));
  configure(config);
  const results = filled.map((f) => f.body.result as { requirements?: { text: string; keywords: string[] }[]; mappings?: { rationale: string }[] });
  check("6 an endpoint's answer without the fields the route fills in is complete at the first attempt", filled.every((f) => f.status === 200 && f.body.attempts === 1) && [results[0], results[2]].every((r) => r.requirements!.length > 0 && r.requirements!.every((q) => same(q.keywords, keywordsOf(q.text)))) && results[1].mappings![0].rationale === "", filled.map((f) => f.text.slice(0, 200)).join(" | "));
  const forKeywords = mock.requests.slice(sentFrom);
  // A step mode keeps its rationale, so only the mappings are looked at.
  const schemaOf = (r: (typeof forKeywords)[number]) => JSON.stringify((r.body.response_format as unknown as { json_schema: { schema: { properties: { mappings: unknown } } } }).json_schema.schema.properties.mappings);
  check("6 and an endpoint is not asked for them", forKeywords.length === 3 && forKeywords[2].body.response_format.type === "json_object" && [forKeywords[0], forKeywords[2]].every((r) => !JSON.stringify([r.body.response_format, r.body.messages[0]]).includes("keywords")) && !schemaOf(forKeywords[1]).includes("rationale"));

  const before = await usedToday();
  check("6 an endpoint's calls and tokens count toward the daily budget", before.calls === 5 && before.tokens === 6000 && !before.estimated, JSON.stringify(before));
  const asked = mock.requests.length;
  mock.prepare({ status: 429, headers: { "retry-after": "30" }, body: { error: { message: "busy at http://10.9.8.7" } } });
  const limited = await post("mapFields");
  check("6 a rate limit at the endpoint → 502 at once, not retried, not counted, nothing from upstream", limited.status === 502 && limited.body.error === "planner provider rate limited" && limited.body.detail === "local answered HTTP 429" && limited.body.attempts === 1 && mock.requests.length === asked + 1 && same(await usedToday(), before), limited.text);
  mock.prepare({ status: 500, body: { error: { message: `failure at ${mock.baseUrl}` } } });
  const broken = await post("mapFields");
  check("6 a 500 at the endpoint → 502 whose text holds no address", broken.status === 502 && broken.body.detail === "local answered HTTP 500" && !/127\.0\.0\.1|http:|failure/.test(broken.text), broken.text);
  mock.prepare(completion({ mappings: "none" }), completion(MAPPING));
  const corrected = await post("mapFields");
  check("6 an endpoint gets the corrective retry too", corrected.status === 200 && corrected.body.attempts === 2 && same(corrected.body.usage, { inputTokens: 2000, outputTokens: 400 }), corrected.text);

  const invented = { ...MAPPING, mappings: [{ ...MAPPING.mappings[0], fieldKey: "invented" }] };
  mock.prepare(completion(invented), completion(MAPPING));
  const checked = await post("mapFields");
  check("6 an endpoint's answer goes through the content checks", checked.status === 200 && checked.body.attempts === 2 && /is not a field of the named state/.test(mock.requests.at(-1)!.body.messages[1].content), checked.text);
  mock.prepare(completion(invented), completion(invented));
  const rejected = await post("mapFields");
  check("6 an invented field twice → 502", rejected.status === 502 && rejected.body.error === "planner output failed validation" && rejected.body.attempts === 2, rejected.text);

  mock.prepare(completion(MAPPING));
  const chosenByCaller = await post("mapFields", { extra: { provider: "claude", model: "evil" } });
  check("6 a provider and a model in the request are ignored", chosenByCaller.status === 200 && chosenByCaller.body.provider === "local" && mock.requests.at(-1)!.body.model === "org/mapper" && !mock.requests.at(-1)!.raw.includes("evil"), chosenByCaller.text);

  mock.prepare(completion(MAPPING, { model: "http://10.9.8.7:8000/v1" }));
  const addressed = await post("mapFields");
  check("6 an address as the reported model is not in the reply", addressed.status === 200 && !("modelReported" in addressed.body) && !addressed.text.includes("10.9.8.7"), addressed.text);

  // Counts nobody can believe. The mapFields prompt is a few thousand characters long.
  const cost = async (...replies: Parameters<typeof mock.prepare>) => {
    const from = await usedToday();
    mock.prepare(...replies);
    const { body, status } = await post("mapFields");
    const to = await usedToday();
    return { status, usage: body.usage, calls: to.calls - from.calls, tokens: to.tokens - from.tokens, estimated: to.estimated };
  };
  const plain = await cost(completion(MAPPING));
  check("6 believable counts are taken as they are", plain.tokens === 1200 && !plain.estimated, JSON.stringify(plain));
  const prose = { body: { model: "x", choices: [{ message: { content: `sorry, ${"x".repeat(4_000)}` } }] } };
  const noJson = await cost(prose);
  check("6 an answer of no use without counts is estimated, prompt and answer", noJson.status === 502 && noJson.calls === 1 && noJson.tokens > 1_000 + 200 && noJson.tokens < 10_000 && noJson.estimated && noJson.usage === undefined, JSON.stringify(noJson));
  const nothing = await cost({ body: "<html>" });
  check("6 so is a 200 without any answer, prompt only", nothing.status === 502 && nothing.tokens > 200 && nothing.tokens < noJson.tokens - 900, JSON.stringify(nothing));
  for (const [what, prompt_tokens, completion_tokens] of [["negative", -1_000_000, -5], ["zero", 0, 0], ["enormous", 1e300, 1e300], ["a safe integer, but no prompt's", 1e9, 1e9], ["fractional", 1.5, 0.5], ["one token each, for a prompt of thousands of characters", 1, 1], ["more than the request let it write", 1e6, 65_536], ["text", "100", "20"]] as const) {
    const odd = await cost(completion(MAPPING, { usage: { prompt_tokens, completion_tokens } }));
    check(`6 counts that are ${what} are estimated, not used and not passed on`, odd.status === 200 && odd.usage === undefined && odd.tokens > 200 && odd.tokens < 10_000, JSON.stringify(odd));
  }
  const half = await cost(completion(MAPPING, { usage: { prompt_tokens: 1000, completion_tokens: 1e9 } }));
  check("6 one side can be believed without the other", same(half.usage, { inputTokens: 1000 }) && half.tokens > 1_000 && half.tokens < 2_000, JSON.stringify(half));
  const full = await cost(completion(MAPPING, { usage: { prompt_tokens: 1000, completion_tokens: 8_192 } }));
  check("6 all that an endpoint may write is believed", full.tokens === 9_192, JSON.stringify(full));
  const failedRun = await cost({ status: 400, body: { error: { code: "json_validate_failed", failed_generation: "{" }, usage: { prompt_tokens: 900, completion_tokens: 900 } } });
  check("6 a 400 can follow a run: the call counts, and the tokens it reports", failedRun.status === 502 && failedRun.calls === 1 && failedRun.tokens === 1_800, JSON.stringify(failedRun));
  const badRequest = await cost({ status: 422, body: {} });
  check("6 one without counts is a call without tokens", badRequest.calls === 1 && badRequest.tokens === 0, JSON.stringify(badRequest));
  // The bounds themselves, for a prompt and an answer of 4,000 characters.
  const believed = (input: number, output: number, max?: number) => { const u = credibleUsage({ inputTokens: input, outputTokens: output }, 4_000, 4_000, max); return [u?.inputTokens !== undefined, u?.outputTokens !== undefined].join(); };
  check("6 the bounds: a token for 20 characters at least, 4 a character and 10,000 at most, and the limit of the request", same([believed(200, 200), believed(199, 199), believed(26_000, 9_011, 8_192), believed(26_001, 9_012, 8_192), believed(1_000, 65_536), believed(1_000, 80_000)], ["true,true", "false,false", "true,true", "false,false", "true,true", "true,false"]), [believed(200, 200), believed(199, 199), believed(26_000, 9_011, 8_192), believed(26_001, 9_012, 8_192), believed(1_000, 65_536), believed(1_000, 80_000)].join(" "));
  check("6 no answer at all may cost no output", same(credibleUsage({ inputTokens: 1000, outputTokens: 0 }, 4_000, 0), { inputTokens: 1000, outputTokens: 0 }));
  configure(KEYS);
  check("6 each provider says what its request lets it write; a fallback inside a Claude call has a limit of its own", same(["claude", "openai", "gemini", "grok"].map((provider) => providerFor({ provider })!.maxOutputTokens ?? null), [16_384, 8_192, null, 8_192]));
  configure(config);
  const huge = await cost(completion(MAPPING, { usage: undefined, choices: [{ message: { content: "x".repeat(3_000_000) } }] }));
  check("6 an endless answer counts for no more than a model can write", huge.status === 502 && huge.tokens < 12_000, JSON.stringify(huge));

  // The deadline: what the route asks for is noted, and a shorter one is given so that the spec does not wait.
  const realTimeout = AbortSignal.timeout;
  const deadlines: number[] = [];
  AbortSignal.timeout = (ms) => (deadlines.push(ms), realTimeout.call(AbortSignal, 200));
  mock.prepare({ hang: true });
  const slow = await post("mapFields").finally(() => (AbortSignal.timeout = realTimeout));
  const waiting = mock.requests.at(-1)!;
  for (let i = 0; i < 40 && !waiting.abandoned; i++) await new Promise((r) => setTimeout(r, 25));
  check("6 an endpoint has the route's deadline; then 504, and the request to it is given up", same(deadlines, [ROUTE_DEADLINE_MS.default]) && slow.status === 504 && slow.body.provider === "local" && waiting.abandoned, `${deadlines} ${slow.text} ${waiting.abandoned}`);

  const spent = await usedToday();
  for (const [name, limit] of [["PLANNER_DAILY_CALL_LIMIT", spent.calls], ["PLANNER_DAILY_TOKEN_LIMIT", spent.tokens]] as const) {
    configure({ ...config, [name]: String(limit) });
    const asked = mock.requests.length;
    const refused = await post("mapFields");
    check(`6 ${name} used up → 429, the endpoint is not asked`, refused.status === 429 && refused.body.error === "daily planner budget reached" && mock.requests.length === asked, refused.text);
  }

  configure({ ...config, [ROUTE_VARIABLES.mapFields]: "locale" });
  const [requestsBefore, contactedBefore] = [mock.requests.length, contacted.length];
  const wrong = await post("mapFields");
  check("6 a job with a wrong route → 503, and no provider is contacted", wrong.status === 503 && wrong.body.error === "planner not configured" && mock.requests.length === requestsBefore && contacted.length === contactedBefore, wrong.text);

  const burst: number[] = [];
  for (let i = 0; i < 90; i++) burst.push((await post("mapFields", { client: "198.51.100.7" })).status);
  configure(config);
  const over = await post("mapFields", { client: "198.51.100.7" });
  check("6 a client's 91st request in a minute → 429, the endpoint is not asked", burst.every((s) => s === 503) && over.status === 429 && over.body.error === "rate limit exceeded" && mock.requests.length === requestsBefore, over.text);
}

/** The target's objective with a requirement no field of the CRM looks like, and a model's mapping for it: the only kind of mapping that changes this plan. */
const WITH_GAP = target.objective.replace(/(\n5\. [^\n]*)/, "$1\n6. A territory code");
const seedStates = (seed as unknown as { states: Parameters<RemotePlanner["inferWorkflow"]>[0]["states"] }).states;
const gapState = seedStates.find((s) => s.page.fields.some((f) => f.name === "Account"))!;
const gapMapping = { requirementId: "r6", stateId: gapState.id, fieldKey: gapState.page.fields.find((f) => f.name === "Account")!.key, confidence: 0.9, rationale: "" };

/** The whole way of a plan: the browser's planner, the route, the endpoint, the stored records, the matrix and the counts. */
async function wholeWay(mock: Awaited<ReturnType<typeof startMock>>) {
  configure({ MODEL_ENDPOINTS: "local", MODEL_ENDPOINT_LOCAL_BASE_URL: mock.baseUrl, MODEL_ENDPOINT_LOCAL_MODEL: "small" });
  const status = PlannerStatusSchema.parse(await (await GET()).json());
  const cells = buildModelMatrix(status, "auto");
  const withGap = { ...objectiveInput, objectiveText: WITH_GAP };
  const parsed = await new HeuristicPlanner().parseObjective(withGap);
  const { states, graph } = structuredClone(seed) as unknown as Pick<Parameters<RemotePlanner["inferWorkflow"]>[0], "states" | "graph">;
  mock.prepare(completion(parsed), completion({ mappings: [gapMapping], stepModes: [] }));
  const planner = createPlanner("open", status) as RemotePlanner;
  await withFetch(
    async (url, init) => (url === "/api/planner" ? POST(new Request("http://localhost/api/planner", { ...init, headers: { origin: "http://localhost", host: "localhost" } })) : realFetch(url, init)),
    async () => planner.inferWorkflow({ parsed: await planner.parseObjective(withGap), states, graph, startUrl: program.application.baseUrl }),
  );
  const rows = modelActivity({ ...program, plannerCalls: planner.takeCalls() }, [], []);
  check("6 with one endpoint, a plan shows it in the matrix and in the counts", planner.kindFor("mapFields") === "open" && same(cells.columns.map((c) => c.provider), ["heuristic", "local"]) && cells.rows.every((r) => r.roles[1] === "active") && same(rows.map((r) => [r.task, r.provider, r.model, r.answered, r.modelsReported]), [["parseObjective", "local", undefined, 1, ["mock-reported"]], ["mapFields", "local", undefined, 1, ["mock-reported"]]]), JSON.stringify([planner.lastError, rows]));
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
  const special = { configured: true, provider: "local" };
  check("7 mixed routes: the default on top, each job's own model, the rules where a route is wrong", same({ ...mixed.raw, models: undefined }, { ...claude, jobs: { parseObjective: special, mapFields: claude, diagnose: rules, composeAssistance: rules } }), mixed.text);
  check("7 models: the registered ones, then those named only in a route, no duplicates, and by name only those whose id ships with the code", same(mixed.body.models?.map((m) => `${m.provider} ${m.model}`), ["claude claude-opus-5-6", "openai gpt-5-mini", "gemini gemini-2.5-flash", "grok grok-4-fast-non-reasoning", "local undefined", "gateway undefined"]), JSON.stringify(mixed.body.models));

  const entries = [mixed.raw, ...Object.values(mixed.raw.jobs as object), ...(mixed.raw.models as object[])] as object[];
  const allowed = (o: object, i: number) => Object.keys(o).every((k) => ["configured", "provider", "model", ...(i === 0 ? ["jobs", "models"] : [])].includes(k));
  check("7 every level holds configured, provider and model only", entries.length === 11 && entries.every(allowed));
  const secrets = [...Object.values(KEYS), "endpoint-key-123456", "3456", mock.baseUrl, "127.0.0.1", String(mock.port), "http", "broken", "unknown-vendor", "some-model", "PLANNER_", "MODEL_ENDPOINT", "_KEY"];
  check("7 no key, address, host, variable name or reason in the text", secrets.every((s) => !mixed.text.includes(s)), secrets.filter((s) => mixed.text.includes(s)).join());

  configure({ ...twoEndpoints(mock.baseUrl), MODEL_ENDPOINT_LOCAL_MODEL: "user:pw@10.1.1.1:8000", [ROUTE_VARIABLES.diagnose]: "gateway/10.0.0.5:8000/v1" });
  const addressed = await read();
  check("7 an address as an endpoint's or a route's model id is not shown", addressed.body.provider === "gateway" && addressed.body.jobs?.diagnose?.configured === false && !/10\.|pw|8000/.test(addressed.text), addressed.text);

  configure({ ...twoEndpoints(mock.baseUrl), PLANNER_PROVIDER: "claude", [ROUTE_VARIABLES.diagnose]: "gateway" });
  const routed = describePlanner();
  check("7 no default provider: configured, with the first routed job's model on top", routed.configured && routed.provider === "gateway" && getProvider("diagnose")?.model === "org/large" && routed.jobs?.parseObjective?.configured === false);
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

/** A program planned at 10 by this kind, with these calls. */
const by = (planner: Program["planner"], plannerCalls?: PlannerCallRecord[]): Program => ({ ...program, planner, plannerCalls, discovery: { ...program.discovery!, startedAt: 1 }, workflow: { ...program.workflow!, changelog: [{ version: "1.0", at: 10, reason: "", source: "discovery" }] } });

async function browserPlanner() {
  check("8 kinds: the four vendors, the rules, and anything else is an open model", same(["claude", "openai", "gemini", "grok", "heuristic", "none", "local"].map(plannerKindOf), ["claude", "openai", "gemini", "grok", "heuristic", "heuristic", "open"]));
  const own: PlannerStatus = { ...LOCAL };
  check("8 an endpoint as the default resolves to an open model with an honest label", configuredLlmKind(own) === "open" && resolvePlannerKind("auto", own) === "open" && resolvePlannerKind("heuristic", own) === "heuristic" && plannerVendor("open") === "Open model" && plannerLabel("open", own) === "Open model planner · local · org/small" && plannerLabel("open", CLAUDE) === "Open model planner" && plannerLabel("claude", CLAUDE) === "Claude planner · claude-opus-5-6", plannerLabel("open", own));

  await withRoute(({ task }) => (task === "diagnose" ? { body: { result: DIAGNOSIS, provider: "local", model: "org/small", attempts: 1, latencyMs: 5 } } : { status: 502, body: { error: "planner provider error", detail: "local answered HTTP 500", provider: "local", model: "org/small" } }), async (sent) => {
    const planner = createPlanner("claude", MIXED) as RemotePlanner;
    const waits: (PlannerWait | null)[] = [];
    planner.onWait = (wait) => waits.push(wait);
    const kinds = () => TASKS.map((t) => planner.kindFor(t));
    check("8 before any call, kindFor gives each job's configured kind", same(kinds(), ["claude", "heuristic", "open", "open"]), JSON.stringify(kinds()));
    const rules = await new HeuristicPlanner().parseObjective(objectiveInput);
    planner.lastError = "an earlier failure";
    const wf = await planner.inferWorkflow({ parsed: rules, states: (seed as unknown as { states: Parameters<RemotePlanner["inferWorkflow"]>[0]["states"] }).states, graph: structuredClone((seed as unknown as { graph: Parameters<RemotePlanner["inferWorkflow"]>[0]["graph"] }).graph), startUrl: program.application.baseUrl });
    check("8 a job on rules: the work is done, no request, no record, lastError untouched", wf.steps.length > 0 && sent.length === 0 && planner.takeCalls().length === 0 && planner.lastError === "an earlier failure");
    check("8 a job on rules announces no wait", waits.length === 0, JSON.stringify(waits));
    const diagnosis = await planner.diagnose(diagnoseInput);
    check("8 after an answer: the kind of the provider that gave it", diagnosis.barrier === "opportunity_visibility" && planner.kindFor("diagnose") === "open" && planner.lastError === null && same(sent, ["diagnose"]));
    await planner.parseObjective(objectiveInput);
    check("8 after a fallback: heuristic, for that job only", same(kinds(), ["heuristic", "heuristic", "open", "open"]) && planner.lastError === "Planner API 502", JSON.stringify([kinds(), planner.lastError]));
    check("8 a job with a model announces its wait, named after that job's model and with the browser's deadline, and ends it", same(waits.map((w) => w && [w.task, w.kind, w.deadlineMs]), [["diagnose", "open", REMOTE_DEADLINE_MS], null, ["parseObjective", "claude", REMOTE_DEADLINE_MS], null]), JSON.stringify(waits));
  });

  await withRoute(() => ({ body: { result: { ...DIAGNOSIS, barrier: "laziness" }, provider: "local", model: "org/small" } }), async () => {
    const planner = createPlanner("claude", MIXED) as RemotePlanner;
    await planner.diagnose(diagnoseInput);
    check("8 a 200 whose result does not fit the schema is a fallback: heuristic", planner.kindFor("diagnose") === "heuristic" && planner.lastError === "the answer did not match the schema" && planner.takeCalls()[0].fallbackReason === planner.lastError);
  });

  // An answered mapFields that leaves the rules' plan as it is: the rules mapped the fields, and the call still counts as answered.
  const states = seedStates;
  const rulesParsed = await new HeuristicPlanner().parseObjective({ ...objectiveInput, objectiveText: WITH_GAP });
  const field = (name: string) => { const s = states.find((x) => x.page.fields.some((f) => f.name === name))!; return { stateId: s.id, fieldKey: s.page.fields.find((f) => f.name === name)!.key }; };
  const mapping = (over: object = {}) => ({ ...gapMapping, ...over });
  const modes = (mode: string, of = states) => of.map((s) => ({ stateId: s.id, mode, rationale: "" }));
  const forms = states.filter((s) => s.page.fields.length);
  check("8 fixture: the sixth requirement is a field no rule can place", rulesParsed.requirements.length === 6 && rulesParsed.requirements[5].kind === "field" && !rulesParsed.requirements[5].judgment);
  for (const [what, result, wanted] of [
    ["nothing", { mappings: [], stepModes: [] }, "heuristic"],
    ["only a mapping below the confidence that is used", { mappings: [mapping({ confidence: 0.4 })], stepModes: [] }, "heuristic"],
    ["a mapping the rules overrule", { mappings: [mapping({ requirementId: "r3", ...field("Search") })], stepModes: [] }, "heuristic"],
    ["a mapping of a judgment the rules have placed", { mappings: [mapping({ requirementId: "r1", ...field("Search") })], stepModes: [] }, "heuristic"],
    ["a mapping the rules make as well", { mappings: [mapping({ requirementId: "r3", ...field("Decision timeline") })], stepModes: [] }, "heuristic"],
    ["ids nobody knows", { mappings: [mapping({ requirementId: "zzz" }), mapping({ stateId: "nope" })], stepModes: [{ stateId: "nope", mode: "guide", rationale: "" }] }, "heuristic"],
    ["modes that automate more than the rules allow", { mappings: [], stepModes: modes("act", forms) }, "heuristic"],
    ["a mapping that fills a gap", { mappings: [mapping()], stepModes: [] }, "open"],
    ["a step mode that is used", { mappings: [], stepModes: modes("guide", forms) }, "open"],
  ] as const) {
    await withRoute(() => ({ body: { result, provider: "local", model: "org/small" } }), async () => {
      const planner = createPlanner("open", LOCAL) as RemotePlanner;
      await planner.inferWorkflow({ parsed: rulesParsed, states, graph: structuredClone((seed as unknown as { graph: Parameters<RemotePlanner["inferWorkflow"]>[0]["graph"] }).graph), startUrl: program.application.baseUrl });
      const [record] = planner.takeCalls();
      check(`8 mapFields answered with ${what}: the fields were mapped by ${wanted}, the call was answered`, planner.kindFor("mapFields") === wanted && planner.lastError === null && record.fallbackReason === undefined, planner.kindFor("mapFields"));
    });
  }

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
  check("8 a program the rules mapped by route still gets the models of the other jobs", programPlannerKind(by("heuristic"), "auto", MIXED) === "claude" && programPlannerKind(by("heuristic"), "heuristic", MIXED) === "heuristic" && programPlannerKind(by("heuristic"), "auto", CLAUDE) === "heuristic" && programPlannerKind(by("open"), "auto", MIXED) === "open");
  check("8 under Heuristic only the rules do every job of a program a model planned, with or without a status", programPlannerKind(by("open"), "heuristic", MIXED) === "heuristic" && programPlannerKind(by("claude"), "heuristic", null) === "heuristic" && programPlannerKind(by("claude"), "llm", MIXED) === "claude");

  // The label of a plan comes from its own call record, not from the endpoint the server has now.
  const call = (at: number, over: Partial<PlannerCallRecord> = {}): PlannerCallRecord => ({ at, task: "mapFields", provider: "endpoint-a", model: "org/first", latencyMs: 1, ...over });
  const now: PlannerStatus = { configured: true, provider: "endpoint-b", model: "other" };
  const label = (planner: Program["planner"], calls?: PlannerCallRecord[]) => plannerLabelFor(planner, now, by(planner, calls));
  check("8 a plan by one endpoint is not labelled with another", label("open", [call(5), call(15, { task: "parseObjective", provider: "endpoint-b" })]) === "Open model planner · endpoint-a · org/first", label("open", [call(5)]));
  check("8 without a record it is labelled as an open model's, without a name", label("open") === "Open model planner" && label("open", [null, { task: "mapFields" }] as unknown as PlannerCallRecord[]) === "Open model planner", label("open"));
  check("8 before there is a plan the label names what would do it", plannerLabelFor("open", now, null) === "Open model planner · endpoint-b · other" && plannerLabelFor("open", now, { ...by("open"), workflow: undefined }) === "Open model planner · endpoint-b · other");
  check("8 the rules' plan says why, when a model was asked", label("heuristic", [call(5)]) === "Heuristic planner — the model's answer changed nothing" && label("heuristic", [call(5, { fallbackReason: "no answer within 28 s" })]) === "Heuristic planner — the model gave no answer to use" && label("heuristic") === "Heuristic planner — by preference");
  const twice = { ...by("heuristic", [call(5)]), workflow: { ...program.workflow!, changelog: [{ version: "1.0", at: 10, reason: "", source: "discovery" as const }, { version: "1.1", at: 20, reason: "", source: "re-plan" as const }] } };
  check("8 the call of an earlier plan says nothing about the present one", mappingCall(twice) === undefined && mappingCall({ ...twice, plannerCalls: [call(5), call(15)] })?.at === 15);
  // An interrupted crawl clears the plan and its changelog; the calls stay. The next plan has one entry again.
  const again: Program = { ...by("heuristic", [call(5)]), discovery: { ...program.discovery!, startedAt: 8 } };
  const leftToRules: PlannerStatus = { ...LOCAL, jobs: { parseObjective: LOCAL, mapFields: RULES, diagnose: LOCAL, composeAssistance: LOCAL } };
  check("8 nor does a call from before a crawl that started over", mappingCall(again) === undefined && plannerLabelFor("heuristic", leftToRules, again) === "Heuristic planner — no model maps the fields" && programPlannerKind(again, "auto", LOCAL) === "heuristic" && mappingCall({ ...again, plannerCalls: [call(5), call(9)] })?.at === 9, plannerLabelFor("heuristic", leftToRules, again));
  check("8 a program without discovery statistics keeps its record", mappingCall({ ...by("open", [call(5)]), discovery: undefined })?.at === 5);
  check("8 a model whose answer changed nothing still does the other jobs; one that failed does not", programPlannerKind(by("heuristic", [call(5)]), "auto", LOCAL) === "open" && programPlannerKind(by("heuristic", [call(5)]), "heuristic", LOCAL) === "heuristic" && programPlannerKind(by("heuristic", [call(5, { fallbackReason: "x" })]), "auto", LOCAL) === "heuristic");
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
    ["preference for a model: as without one", view(MIXED, "llm"), ["rules,claude claude-opus-5-6,local org/small", "fan", "ann", "fna", "fna"]],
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
      call({ latencyMs: 9_000, fallbackReason: "no answer within 28 s" }),
      call({ task: "parseObjective", provider: "claude", model: "claude-opus-5-6", latencyMs: 7_000, fallbackReason: "Planner API 504: planner timed out" }),
      call({ model: undefined, fallbackReason: "Planner API 429: rate limit exceeded" }),
      { ...call(), latencyMs: "fast" }, { ...call(), task: "writePoem" }, { ...call(), inputTokens: -1 }, { ...call(), at: undefined }, null, "text",
    ] as PlannerCallRecord[],
  };
  const runs = [run("h", "human"), run("s", "synthetic"), run("a", "agent"), run("other", "human", "another-program")];
  const events = [
    event("h", call({ task: "diagnose", latencyMs: 50 })), event("s", call({ task: "diagnose", latencyMs: 70 })), event("s", call({ task: "diagnose", latencyMs: 90 })), event("a", call({ task: "diagnose" })),
    event("gone", call({ task: "diagnose" })), event("other", call({ task: "diagnose" })), event("h", { task: "diagnose" }), event("h", undefined), event("h", call(), "note"),
  ];
  const rows = modelActivity(planned, runs, events);
  check("11 null among the runs and events is survived and changes nothing", same(modelActivity(planned, [null, ...runs] as Run[], [null, undefined, ...events] as RunEvent[]), rows));
  const row = (source: string, task: string, model: string | undefined = "org/small") => rows.find((r) => r.source === source && r.task === task && r.model === model);
  check("11 rows: sources in order, jobs in order, one per provider and model asked for", same(rows.map((r) => `${r.source} ${r.task} ${r.provider} ${r.model ?? "-"} ${r.calls}`), [
    "planning parseObjective claude claude-opus-5-6 1", "planning mapFields local org/small 4", "planning mapFields local - 1", "human diagnose local org/small 1", "synthetic diagnose local org/small 2", "agent diagnose local org/small 1",
  ]), JSON.stringify(rows.map((r) => [r.source, r.task, r.model, r.calls])));
  const main = row("planning", "mapFields") as ModelActivityRow;
  check("11 answered, asked again, rejected and all fallbacks", same([main.answered, main.askedAgain, main.rejected, main.fellBack], [2, 1, 1, 2]), JSON.stringify(main));
  check("11 a timeout and a rate limit are fallbacks, not rejected answers", row("planning", "parseObjective", "claude-opus-5-6")?.rejected === 0 && rows.find((r) => r.model === undefined)?.rejected === 0 && rows.find((r) => r.model === undefined)?.fellBack === 1);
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
  await wholeWay(mock);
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
