/**
 * The planning ensemble between the server and the browser (no browser, no key, no network beyond a stand-in on 127.0.0.1). Run from synforma/:
 *   npx tsx verify/ensemble-wiring.spec.ts
 * Verifies: which entries of PLANNER_ENSEMBLE count, and that a warning never holds a value; what the status says of the
 * participants; POST /api/planner with `member`: who answers, who is refused, and that every guard stands where it stood;
 * the browser's call to one member over every kind of answer; which planner a preference and a stored program get, and
 * what it is made of; that with the variable unset and the default preference no request names a member and a plan is
 * what the single-model planner makes.
 */
import { POST } from "../app/api/planner/route";
import { GET } from "../app/api/planner/status/route";
import { describeDecisionProvider } from "../lib/synforma/decisions/server";
import type { Decider } from "../lib/synforma/decisions/types";
import type { MemberReply, Ruling } from "../lib/synforma/ensemble";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { answeredBy, type LLMProvider } from "../lib/synforma/planner/server";
import { PLANNER_JOBS } from "../lib/synforma/models/jobs";
import { participantFor, participants, ROUTE_VARIABLES } from "../lib/synforma/models/server/routing";
import { createMemberCall, createPlanner, HeuristicPlanner, plannerLabel, programPlannerKind, RemotePlanner, resolvePlannerKind } from "../lib/synforma/planner";
import { PlannerStatusSchema, type PlannerRequest, type PlannerStatus } from "../lib/synforma/planner/protocol";
import { ROUTE_ERRORS } from "../lib/synforma/planner/remote";
import { getUsageStore } from "../lib/synforma/server/guard/usage-store";
import { TARGET_APPS } from "../lib/synforma/targets";
import type { PlannerCallRecord, Program, SynformaSettings } from "../lib/synforma/types";
import { loadDiscovered } from "./fixtures/discovered";
import { completion, startMock, type MockRequest } from "./fixtures/openai-compatible-mock";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail.slice(0, 600)}` : ""}`);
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

/** Nothing but the stand-in may be reached. */
const contacted: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  contacted.push(url);
  if (new URL(url).hostname !== "127.0.0.1") throw new Error("the spec reaches no vendor");
  return realFetch(input, init);
}) as typeof fetch;

async function withFetch<T>(answer: (url: string, init: RequestInit) => Promise<Response>, work: () => Promise<T>): Promise<T> {
  const inner = globalThis.fetch;
  globalThis.fetch = ((url: unknown, init: RequestInit) => answer(String(url), init)) as typeof fetch;
  try {
    return await work();
  } finally {
    globalThis.fetch = inner;
  }
}

/** The store takes the storage it finds when it is first imported, so this comes before anything that imports it. */
const KEY = "synforma-store-v1";
const kept = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } });

type Mock = Awaited<ReturnType<typeof startMock>>;
const endpoints = (baseUrl: string) => ({
  MODEL_ENDPOINTS: "local,gateway",
  MODEL_ENDPOINT_LOCAL_BASE_URL: baseUrl,
  MODEL_ENDPOINT_LOCAL_MODEL: "small",
  MODEL_ENDPOINT_GATEWAY_BASE_URL: baseUrl,
  MODEL_ENDPOINT_GATEWAY_MODEL: "org/large",
});
const status = async () => {
  const text = await (await GET()).text();
  return { text, raw: JSON.parse(text) as Record<string, unknown>, parsed: PlannerStatusSchema.parse(JSON.parse(text)) };
};
/** Who takes part, as the server knows them. What a browser sees of it is checked apart. */
const named = async () => participants().map((m) => `${m.name} ${m.model}`).join(", ");
const LOCAL_ONE = { configured: true, provider: "local" };

// ─────────────── 1 The variable and the status ───────────────

async function variable() {
  const keys = { ANTHROPIC_API_KEY: "sk-ant-FAKE-aaaaaaaaaaaa", OPENAI_API_KEY: "sk-FAKE-bbbbbbbbbbbb" };
  const base = { ...endpoints("https://gpu.internal.example/v1"), ...keys, MODEL_ENDPOINT_LOCAL_API_KEY: "endpoint-key-123456", PLANNER_PROVIDER: "openai", [ROUTE_VARIABLES.diagnose]: "rules" };
  configure(base);
  const without = (await status()).text;
  check("1 unset: the status has no ensemble", !without.includes("ensemble"));
  for (const value of ["", "  ", "off", " OFF ", ",", " , ,"]) {
    warnings.length = 0;
    configure({ ...base, PLANNER_ENSEMBLE: value });
    check(`1 ${JSON.stringify(value)} is off: the status is the same text, nothing is logged`, (await status()).text === without && warnings.length === 0, warnings.join());
  }

  for (const [value, wanted] of [
    ["claude", "claude claude-opus-5-6"],
    ["local, Claude ,openai", "local small, claude claude-opus-5-6, openai gpt-5-mini"],
    ["openai,claude", "openai gpt-5-mini, claude claude-opus-5-6"],
    ["GATEWAY/meta-llama/Llama-3.3:FP8", "gateway meta-llama/Llama-3.3:FP8"],
    ["local,local/other", "local small, local other"],
    ["claude,anthropic,claude/claude-opus-5-6,local,claude", "claude claude-opus-5-6, local small"],
    [",claude,,local,", "claude claude-opus-5-6, local small"],
  ]) {
    warnings.length = 0;
    configure({ ...base, PLANNER_ENSEMBLE: value });
    const got = await named();
    check(`1 ${JSON.stringify(value)}: participants in the order of the list, each once, nothing logged`, got === wanted && warnings.length === 0, `${got} ${warnings.join()}`);
  }

  // A problem is reported once per process, so each case puts its entry in another place.
  for (const [i, [what, entry, problem]] of ([
    ["an unknown name", "s3cr3tvalue", "names a provider"],
    ["a vendor without a key", "gemini", "names a provider"],
    ["the rules", "rules", "names a provider"],
    ["the word off beside others", "off", "names a provider"],
    ["the endpoint's own key as its model", "local/endpoint-key-123456", "names a provider"],
    ["the endpoint's own host as its model", "local/gpu.internal.example", "names a provider"],
    ["no model after the slash", "local/", "is not a valid model"],
    ["no provider before the slash", "/s3cr3tvalue", "is not a valid model"],
    ["a model with a space", "local/s3cr3t value", "is not a valid model"],
    ["an address as the model", "local/http://s3cr3t.example", "is not a valid model"],
  ] as const).entries()) {
    warnings.length = 0;
    configure({ ...base, PLANNER_ENSEMBLE: `claude,${",".repeat(i)}${entry},local` });
    const got = [await named(), await named()];
    check(`1 ${what} is left out, the others stay, one warning with the place and not the value`, got.every((g) => g === "claude claude-opus-5-6, local small") && warnings.length === 1 && warnings[0].startsWith(`[synforma] PLANNER_ENSEMBLE: entry ${i + 2} ${problem}`) && warnings[0].endsWith("; left out") && !/s3cr3t|123456|internal|gemini/.test(warnings[0]), `${got[0]} ${warnings.join(" | ")}`);
  }
  // A key or an address put where a model belongs is none, whichever provider it was given to and whoever it belongs to.
  const every = { ...base, GEMINI_API_KEY: "AIza-FAKE-cccccccccc", XAI_API_KEY: "xai-FAKE-dddddddddd", XAI_BASE_URL: "https://grok.internal.example/v1", CLOUDFLARE_API_TOKEN: "cf-FAKE-eeeeeeeeee" };
  const FAKE = /FAKE|123456|internal/;
  for (const [i, entry] of ["openai/sk-FAKE-bbbbbbbbbbbb", "claude/sk-ant-FAKE-aaaaaaaaaaaa", "gemini/AIza-FAKE-cccccccccc", "grok/xai-FAKE-dddddddddd", "claude/sk-FAKE-bbbbbbbbbbbb", "openai/endpoint-key-123456", "gateway/sk-ant-fake-AAAAAAAAAAAA", "local/cf-FAKE-eeeeeeeeee"].entries()) {
    warnings.length = 0;
    configure({ ...every, PLANNER_ENSEMBLE: `claude,${",".repeat(20 + i)}${entry},local` });
    const { text } = await status();
    check(`safety-8: ${entry.split("/")[0]} with a secret as its model is left out (${i + 1})`, (await named()) === "claude claude-opus-5-6, local small" && !FAKE.test(text) && warnings.length === 1 && warnings[0].startsWith(`[synforma] PLANNER_ENSEMBLE: entry ${i + 22} `) && !FAKE.test(warnings[0]), `${text} ${warnings.join(" | ")}`);
    const elsewhere = { "x-forwarded-for": "198.51.100.11" };
    const asked = await post({ ...MAP, member: entry }, elsewhere);
    check(`safety-8: and a request for it is a stranger's (${i + 1})`, asked.status === 400 && same(asked.body, STRANGER) && participantFor("mapFields", `${entry.split("/")[0]}#3`) === null, asked.text);
  }
  // What is no key and has not the form of a name, or is part of another setting, is used, and its name stays here (point 32).
  for (const [i, [entry, provider]] of ([["xai/grok.internal.example", "grok"], ["openai/meta(llama)", "openai"], ["openai/name@main", "openai"], ["claude/grok.internal", "claude"], [`openai/${"m".repeat(101)}`, "openai"]] as const).entries()) {
    warnings.length = 0;
    configure({ ...every, PLANNER_ENSEMBLE: `${entry},local` });
    const { text, parsed } = await status();
    check(`32: ${entry.slice(0, 30)}: configured, with its name withheld everywhere, and a warning that does not say it`, same(parsed.ensemble, [{ configured: true, provider }, LOCAL_ONE]) && !text.includes(entry.slice(entry.indexOf("/") + 1)) && warnings.length <= 1 && !warnings.join().includes(entry.slice(entry.indexOf("/") + 1)), `${i} ${text} ${warnings.join()}`);
    const [byName, byPlace] = [participantFor("mapFields", entry), participantFor("mapFields", `${provider}#1`)];
    check("52: a request names it by its place, and nobody can find the name by asking for it", byName === null && byPlace?.model === entry.slice(entry.indexOf("/") + 1));
  }
  warnings.length = 0;
  // Point 52: a form cannot tell a key from a name, so the status names a model only where its id ships with the code.
  const LOOKS_LIKE_A_NAME = ["admin:Hunter2secret", "admin:Hunter2secret/proxy.corp", "llm-7.corp.example/v1", "sk_live_51HabcDEFghiJKLmno", "xoxb-1234567890-abcdefghij", "nvapi-AbCdEfGhIjKlMnOp", "r8_AbCdEfGhIjKlMnOp", "pplx-AbCdEfGhIjKlMnOp", "0123456789abcdef0123456789abcdef0123456789abcdef", "@cf/meta/llama-3.1-8b-instruct", "claude-3-5-sonnet@20240620", "gpt-5.2"];
  for (const variable of ["OPENAI_MODEL", "MODEL_ENDPOINT_LOCAL_MODEL", "PLANNER_ENSEMBLE", ROUTE_VARIABLES.diagnose, "JEV_MODEL"]) {
    const shown: string[] = [];
    for (const value of LOOKS_LIKE_A_NAME) {
      configure({ ...every, PLANNER_ENSEMBLE: "openai,local,claude", TYPESAFE_API_KEY: "ts-FAKE-ffffffffff", [variable]: variable.startsWith("PLANNER") ? `openai/${value}` : value });
      const text = (await status()).text + JSON.stringify(describeDecisionProvider());
      if (text.includes(value)) shown.push(`${value}: ${text}`);
    }
    check(`52, safety-r3-7: what stands in ${variable} and is no id of this code is in no status, also where it has the form of a name`, shown.length === 0, shown.join(" | "));
  }
  for (const name of ["JEV_MODEL", "TYPESAFE_API_KEY"]) delete process.env[name];
  configure({ ...every, OPENAI_MODEL: "gpt-5-mini", PLANNER_ENSEMBLE: "openai,openai/claude-opus-5-6" });
  check("52: an id that ships with the code is named, whichever variable holds it", same((await status()).parsed.ensemble, [{ configured: true, provider: "openai", model: "gpt-5-mini" }, { configured: true, provider: "openai", model: "claude-opus-5-6" }]), (await status()).text);
  configure({ ...every, PLANNER_ENSEMBLE: "openai/one,openai/two,openai/one" });
  check("52: two models of one provider are two, each by its place", same((await status()).parsed.ensemble, [{ configured: true, provider: "openai" }, { configured: true, provider: "openai" }]) && ["openai#1", "openai#2", "openai#3"].map((m) => participantFor("mapFields", m)?.model ?? null).join() === "one,two,", (await status()).text);
  // What withheld a name before withholds it in an answer still, also when the endpoint says it back (points 32 and 52).
  configure({ ...every, HOSTNAME: "runs-other-model-here" });
  const answers = (model: string) => answeredBy({ name: "local", model } as LLMProvider, model);
  check("52: an endpoint that served a request under a name vouches for it", same(answers("org/new-model"), { provider: "local", model: "org/new-model", modelReported: "org/new-model" }) && same(answeredBy({ name: "local", model: "org/new" } as LLMProvider, "org/new-2027"), { provider: "local", modelReported: "org/new-2027" }) && same(answeredBy({ name: "local", model: "org/new" } as LLMProvider), { provider: "local" }));
  check("52: and not for a part of another setting, the known beginning of a key, an address, or what has not the form of a name", ["other-model", "sk-proj-OTHER-KEY-9999999999", "sk-FAKE-bbbbbbbbbbbb", "http://10.0.0.5:8000/v1", "gpu.internal.example", "(hidden)one"].every((m) => same(answers(m), { provider: "local" })), JSON.stringify(answers("other-model")));
  delete process.env.HOSTNAME;
  warnings.length = 0;
  configure({ ...every, [ROUTE_VARIABLES.mapFields]: "openai/sk-ant-FAKE-aaaaaaaaaaaa", GEMINI_MODEL: "AIza-FAKE-cccccccccc" });
  delete process.env.CLOUDFLARE_API_TOKEN;
  const routedText = (await status()).text;
  check("safety-8: a job's route and a vendor's own variable are held to the same", !FAKE.test(routedText) && !FAKE.test(warnings.join()) && warnings.length === 2 && (JSON.parse(routedText) as PlannerStatus).jobs?.mapFields?.configured === false, `${routedText} ${warnings.join(" | ")}`);
  // Whatever stands where a model belongs is held to the same rule, also in the vendors' own variables (safety-r2-2).
  const SECRET = /user:pass|internal|10\.0\.0|FAKE|OTHER|agents-token|account-id|typesafe\.example/;
  const more = { ...every, SYNFORMA_MCP_TOKEN: "agents-token-1234567", CLOUDFLARE_ACCOUNT_ID: "account-id-0987654321", TYPESAFE_BASE_URL: "https://typesafe.example/v1", XAI_API_KEY: '"xai-FAKE-dddddddddd"' };
  const pasted: [string, string][] = [
    ["an address with user name and password", "https://user:pass@proxy.internal.corp/v1"],
    ["an address in the local network", "http://10.0.0.5:8000/v1"],
    ["a host and port", "gpu.internal.corp:8000"],
    ["the token of the agent endpoint", "agents-token-1234567"],
    ["the account", "account-id-0987654321"],
    ["the decision model's host", "typesafe.example"],
    ["a key that is set in no variable", "sk-proj-OTHER-KEY-9999999999"],
    ["a key whose last character is missing", "sk-FAKE-bbbbbbbbbbb"],
    ["a key whose variable holds it in quotes", "xai-FAKE-dddddddddd"],
    ["the same, pasted with them", '"xai-FAKE-dddddddddd"'],
    ["a key with a character missing in its middle", "sk-FAKEbbbbbbbbbbbb"],
    ["a token with a character missing in its middle", "agents-token-134567"],
  ];
  for (const variable of ["OPENAI_MODEL", "ANTHROPIC_MODEL", "GEMINI_MODEL", "XAI_MODEL", "JEV_MODEL", "PLANNER_ENSEMBLE", ROUTE_VARIABLES.mapFields]) {
    const shown: string[] = [];
    for (const [what, value] of pasted) {
      configure({ ...more, PLANNER_ENSEMBLE: "openai,claude,gemini,grok,local", TYPESAFE_API_KEY: "ts-FAKE-ffffffffff", [variable]: variable.startsWith("PLANNER") ? `openai/${value}` : value });
      const { text } = await status();
      if (SECRET.test(text) || SECRET.test(JSON.stringify(describeDecisionProvider())) || Boolean((JSON.parse(text) as PlannerStatus).ensemble?.some((m) => m.provider === "local")) === (variable === "PLANNER_ENSEMBLE")) shown.push(`${what}: ${text}`);
    }
    check(`safety-r2-2: no address, key or token put into ${variable} reaches the browser, and the other models stay`, shown.length === 0, shown.join(" | "));
  }
  for (const name of ["JEV_MODEL", "OPENAI_MODEL", "XAI_MODEL", "GEMINI_MODEL", "TYPESAFE_API_KEY", "TYPESAFE_BASE_URL", "SYNFORMA_MCP_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]) delete process.env[name];
  check("safety-r2-2: nor is one of them in a line of the log", !SECRET.test(warnings.join()), warnings.join(" | "));
  configure({ ...base, PLANNER_ENSEMBLE: "local/sk-learn,gateway/xai-org/grok-1,local/hf_small" });
  check("safety-r2-2: an ordinary id that begins like a key is an id", (await named()) === "local sk-learn, gateway xai-org/grok-1, local hf_small", await named());
  configure({ ...base, MODEL_ENDPOINT_LOCAL_API_KEY: "large", PLANNER_ENSEMBLE: "gateway/large,local" });
  check("safety-8: a placeholder for a key rules out no other provider's model of that name", (await named()) === "gateway large, local small", await named());

  configure({ ...base, PLANNER_ENSEMBLE: "mistral,local/" });
  check("1 a list with nothing usable: no ensemble in the status", (await status()).text === without);

  configure({ ...base, PLANNER_ENSEMBLE: "local/org/extra,claude" });
  const on = await status();
  const { ensemble, ...rest } = on.raw;
  check("1 with participants the rest of the status is what it was", same(rest, JSON.parse(without)), on.text);
  check("1 an entry holds configured and provider, the model where the code ships its id, and nothing else", same(ensemble, [{ configured: true, provider: "local" }, { configured: true, provider: "claude", model: "claude-opus-5-6" }]), JSON.stringify(ensemble));
  const secrets = [...Object.values(keys), "123456", "internal", "http", "PLANNER_", "MODEL_ENDPOINT"];
  check("1 no key, address or variable name", secrets.every((s) => !on.text.includes(s)));
  check("1 a status without the field is read as before, and one with it keeps it", PlannerStatusSchema.parse({ configured: false, provider: "none" }).ensemble === undefined && on.parsed.ensemble?.length === 2);
}

// ─────────────── 2 The route ───────────────

const target = TARGET_APPS[0];
const MAP = {
  task: "mapFields",
  parsed: { title: "Set the budget", population: "Sales", targetBehavior: "Set the budget", policyConstraints: [], objectHints: [], entryHints: [], confidence: 0.8, requirements: [{ id: "r1", text: "Set the budget", kind: "field", keywords: ["budget"], judgment: false }], successDefinition: "The budget is set" },
  states: [{ id: "s1", label: "New deal", route: "/deals/new", fields: [{ key: "budget", name: "Budget", role: "textbox" }] }],
} satisfies PlannerRequest;
const MAPPING = { mappings: [{ requirementId: "r1", fieldKey: "budget", stateId: "s1", confidence: 0.9, rationale: "Same name." }], stepModes: [] };
const DIAGNOSE = { task: "diagnose", step: { id: "s", title: "Fill", judgment: false, commit: false, requirementIds: [] }, signals: [{ type: "hesitation", magnitude: 1, detail: "WHAT A PERSON DID" }], requirements: [] } satisfies PlannerRequest;
const COMPOSE = { task: "composeAssistance", step: { ...DIAGNOSE.step, fieldNames: [] }, requirements: [], hypothesis: { stepId: "s", barrier: "opportunity_visibility", confidence: 0.5, evidence: [], alternatives: [] }, technique: { id: "t", name: "T", mechanism: "", description: "", example: "", mode: "guide", cautions: [] }, policyConstraints: [] } satisfies PlannerRequest;

const HOME = { "content-type": "application/json", origin: "http://localhost", host: "localhost" };
async function post(body: unknown, headers: Record<string, string> = {}) {
  const res = await POST(new Request("http://localhost/api/planner", { method: "POST", headers: { ...HOME, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
}
const usedToday = async () => (await getUsageStore().read(`planner/${new Date().toISOString().slice(0, 10)}`, new AbortController().signal)) ?? { calls: 0, tokens: 0, estimated: false };
const STRANGER = { error: "member not in the ensemble" };

async function route(mock: Mock) {
  const base = { ...endpoints(mock.baseUrl), [ROUTE_VARIABLES.parseObjective]: "gateway", [ROUTE_VARIABLES.mapFields]: "gateway" };
  const on = { ...base, PLANNER_ENSEMBLE: "local,gateway/org/extra" };
  configure(base);
  mock.prepare(completion(MAPPING));
  const plain = await post(MAP);
  const plainSent = mock.requests.at(-1)!.raw;
  configure(on);
  mock.prepare(completion(MAPPING));
  const beside = await post(MAP);
  const timeless = (b: Record<string, unknown>) => ({ ...b, latencyMs: 0 });
  check("2 without `member` the job's own model answers, asked in the same words as without an ensemble", beside.status === 200 && beside.body.provider === "gateway" && mock.requests.at(-1)!.body.model === "org/large" && !("model" in beside.body) && beside.body.modelReported === "mock-reported" && mock.requests.at(-1)!.raw === plainSent && same(timeless(beside.body), timeless(plain.body)), beside.text);

  for (const [member, provider, model] of [["local#1", "local", "small"], ["gateway#2", "gateway", "org/extra"]]) {
    const before = await usedToday();
    mock.prepare(completion(MAPPING, { model }));
    const r = await post({ ...MAP, member });
    const sent = mock.requests.at(-1)!;
    const after = await usedToday();
    check(`2 member ${member}: that model answers, and the reply carries the name it answered under`, r.status === 200 && r.body.provider === provider && r.body.model === model && r.body.modelReported === model && sent.body.model === model, r.text);
    check(`2 member ${member}: it is asked what any model is asked, and counts as one call with its tokens`, sent.raw.replace(JSON.stringify(model), JSON.stringify("org/large")) === plainSent && after.calls - before.calls === 1 && after.tokens - before.tokens === 1200, JSON.stringify([before, after]));
  }
  const reading = await new HeuristicPlanner().parseObjective({ objectiveText: target.objective, appName: target.name });
  mock.prepare(completion(reading));
  const read = await post({ task: "parseObjective", objectiveText: target.objective, appName: target.name, member: "local#1" });
  check("2 a participant reads the objective too", read.status === 200 && mock.requests.at(-1)!.body.model === "small" && read.body.modelReported === "mock-reported", read.text.slice(-200));

  const refusedWith = async (name: string, body: unknown, wanted: number, answer: unknown, headers?: Record<string, string>) => {
    const [asked, before] = [mock.requests.length, await usedToday()];
    const r = await post(body, headers);
    check(`2 ${name} → ${wanted}, no model asked, nothing counted`, r.status === wanted && same(answer, typeof answer === "string" ? r.body.error : r.body) && mock.requests.length === asked && same(await usedToday(), before), r.text);
  };
  // "gateway" is the configured gateway/org/large, and only gateway/org/extra takes part.
  const strangers: unknown[] = ["gateway", "gateway/org/large", "gateway/org/extra", "local", "local/small", "Local#1", "gateway#1", "local#2", "local#0", "local#01", "local#3", "claude#1", "rules#1", "", "constructor#1", null, 1, {}, ["local#1"], { provider: "local", place: 1 }];
  for (const member of strangers) await refusedWith(`member ${JSON.stringify(member)}`, { ...MAP, member }, 400, STRANGER, { "x-forwarded-for": "198.51.100.10" });
  const others = [" local#1", "local#1 ", "local#1\n", "local#", "#1", "1", "local#1e0", "local#-1", "local#1.0", "local#\uff11", "local#1,gateway#2", "__proto__#1", "heuristic#1", "off", "/", "local/", "local##1", "local#100"];
  check("2 nor does anything else that is close to a participant's place name one", others.every((member) => participantFor("mapFields", member) === null), others.filter((member) => participantFor("mapFields", member)).join());
  // Two providers can serve a model of one name.
  configure({ ...on, PLANNER_ENSEMBLE: "local/org/large" });
  await refusedWith("another provider at a participant's place", { ...MAP, member: "gateway#1" }, 400, STRANGER);
  configure({ ...on, PLANNER_ENSEMBLE: "local/org/large,gateway" });
  mock.prepare(completion(MAPPING));
  check("2 of two participants with one model id the named one answers", (await post({ ...MAP, member: "gateway#2" })).body.provider === "gateway");
  configure(on);
  for (const request of [DIAGNOSE, COMPOSE]) await refusedWith(`a participant for ${request.task}, which the ensemble does not do`, { ...request, member: "local#1" }, 400, STRANGER);
  for (const value of ["off", ""]) {
    configure({ ...on, PLANNER_ENSEMBLE: value });
    await refusedWith(`a member with PLANNER_ENSEMBLE=${JSON.stringify(value)}`, { ...MAP, member: "local#1" }, 400, STRANGER);
  }
  for (const [what, value] of [["left to the rules", "rules"], ["with a wrong route", "nowhere"]]) {
    configure({ ...on, [ROUTE_VARIABLES.mapFields]: value });
    await refusedWith(`a participant, for a job ${what}`, { ...MAP, member: "local#1" }, 503, { error: "planner not configured" });
    await refusedWith(`a stranger, for a job ${what}`, { ...MAP, member: "claude" }, 400, STRANGER);
  }

  // The guards, each where it stood.
  configure(on);
  const member = "local#1";
  await refusedWith("a participant from another origin", { ...MAP, member }, 403, "request origin not allowed", { origin: "https://elsewhere.example" });
  await refusedWith("a stranger from another origin: the origin comes first", { ...MAP, member: "claude" }, 403, "request origin not allowed", { origin: "https://elsewhere.example" });
  await refusedWith("a participant in a body that is too large", { ...MAP, member, filler: "x".repeat(520 * 1024) }, 413, { error: "request body too large" });
  await refusedWith("a body that is not JSON", `{"member":"local#1"`, 400, { error: "request body is not valid JSON" });
  await refusedWith("a participant with a request that is none", { task: "mapFields", member }, 400, "invalid planner request");
  const spent = await usedToday();
  for (const [name, limit] of [["PLANNER_DAILY_CALL_LIMIT", spent.calls], ["PLANNER_DAILY_TOKEN_LIMIT", spent.tokens]] as const) {
    configure({ ...on, [name]: String(limit) });
    await refusedWith(`${name} used up`, { ...MAP, member }, 429, "daily planner budget reached");
    await refusedWith(`${name} used up, a stranger: the member comes before the budget`, { ...MAP, member: "claude" }, 400, STRANGER);
  }
  configure({ ...on, PLANNER_DAILY_CALL_LIMIT: String(spent.calls + 1) });
  mock.prepare(completion(MAPPING));
  check("2 one call below the limit one member is asked, and the next is not", (await post({ ...MAP, member })).status === 200 && (await post({ ...MAP, member: "gateway#2" })).status === 429);

  configure(on);
  mock.prepare({ status: 429, body: { error: "busy" } });
  const busy = await post({ ...MAP, member });
  check("2 a vendor's rate limit is that member's: 502 with its own words and the member's name", busy.status === 502 && busy.body.error === "planner provider rate limited" && busy.body.provider === "local", busy.text);
  const wrote = JSON.stringify({ error: { message: "upstream http://llm-7.internal.corp:9000/v1 (10.2.3.4) refused; org key AKIA-OTHER-KEY-123" } });
  for (const vendor of ["openai", "grok"]) {
    configure({ ...on, [vendor === "openai" ? "OPENAI_API_KEY" : "XAI_API_KEY"]: "sk-FAKE-bbbbbbbbbbbb", [vendor === "openai" ? "OPENAI_BASE_URL" : "XAI_BASE_URL"]: mock.baseUrl, PLANNER_ENSEMBLE: `${vendor},local` });
    mock.prepare({ status: 400, body: wrote });
    const gateway = await post({ ...MAP, member: `${vendor}#1` });
    check(`safety-r2-8: what a server behind ${vendor}'s base URL writes in an error stays on the server`, gateway.status === 502 && !/internal|10\.2\.3|AKIA/.test(gateway.text) && /answered HTTP 400/.test(gateway.text), gateway.text);
  }
  // A withheld name is withheld in every answer as well, also when the server itself says it back (point 32).
  configure({ ...on, PLANNER_ENSEMBLE: "local/(hidden)one" });
  mock.prepare(completion(MAPPING, { model: "(hidden)one" }), { status: 400, body: wrote });
  const [named200, named502] = [await post({ ...MAP, member: "local#1" }), await post({ ...MAP, member: "local#1" })];
  check("32: nor is a withheld name in an answer, whichever it is", named200.status === 200 && named502.status === 502 && !/hidden/.test(named200.text + named502.text) && !("model" in named200.body) && !("modelReported" in named200.body), `${named200.text} ${named502.text}`);
  configure(on);
  mock.prepare(completion({ mappings: "none" }), completion(MAPPING));
  const corrected = await post({ ...MAP, member });
  check("2 a member gets the corrective retry from the same model", corrected.status === 200 && corrected.body.attempts === 2 && mock.requests.slice(-2).every((r) => r.body.model === "small"), corrected.text);
  const invented = completion({ ...MAPPING, mappings: [{ ...MAPPING.mappings[0], fieldKey: "invented" }] });
  mock.prepare(invented, invented);
  check("2 a member's answer goes through the content checks", (await post({ ...MAP, member })).body.error === "planner output failed validation");
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => realTimeout.call(AbortSignal, 200);
  mock.prepare({ hang: true });
  const slow = await post({ ...MAP, member }).finally(() => (AbortSignal.timeout = realTimeout));
  check("2 a member has the route's deadline", slow.status === 504 && slow.body.error === "planner timed out" && slow.body.provider === "local" && !("model" in slow.body), slow.text);

  const client = { "x-forwarded-for": "198.51.100.9" };
  let early = 0;
  for (let i = 0; i < 90; i++) early += Number((await post({ ...MAP, member: "claude" }, client)).status === 400);
  const over = await post({ ...MAP, member }, client);
  check("2 the limit per client holds for members: the 91st request in a minute → 429", early === 90 && over.status === 429 && over.body.error === "rate limit exceeded", `${early} ${over.text}`);
}

// ─────────────── 3 The browser's call ───────────────

const MEMBER = { id: "model:local/org/small", provider: "local", model: "org/small", place: 1 };
const never = new AbortController().signal;
const json = (body: unknown, code = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: code });

async function memberCall() {
  const sent: { url: string; init: RequestInit }[] = [];
  const answers: (() => Promise<Response> | Response)[] = [];
  const ask = (answer: () => Promise<Response> | Response, call = createMemberCall(), request: PlannerRequest = MAP, member: Parameters<typeof call>[0] = MEMBER): Promise<MemberReply> => {
    answers.push(answer);
    return call(member, request, never);
  };
  await withFetch(
    async (url, init) => (sent.push({ url, init }), answers.shift()!()),
    async () => {
      const ok = await ask(() => json({ result: MAPPING, provider: "local", model: "org/small", attempts: 1, latencyMs: 3, usage: { inputTokens: 5, outputTokens: 2 } }));
      check("3 200: the result and what the route says about the call", ok.ok && same(ok.result, MAPPING) && same(ok.meta, { provider: "local", model: "org/small", attempts: 1, latencyMs: 3, usage: { inputTokens: 5, outputTokens: 2 } }), JSON.stringify(ok));
      check("3 one POST to the planner route: the request with `member` beside its fields", sent.length === 1 && sent[0].url === "/api/planner" && sent[0].init.method === "POST" && same(JSON.parse(String(sent[0].init.body)), { ...MAP, member: "local#1" }) && new Headers(sent[0].init.headers).get("content-type") === "application/json");
      check("3 the signal goes with it", sent[0].init.signal === never);
      check("3 the request is not changed", !("member" in MAP));
      await ask(() => json({ result: MAPPING }), createMemberCall("/elsewhere"), MAP, { id: "model:claude#2", provider: "claude", place: 2 });
      check("3 a member is named by its provider and its place, whether or not its model is known; the endpoint can be another", sent[1].url === "/elsewhere" && (JSON.parse(String(sent[1].init.body)) as { member: string }).member === "claude#2");

      for (const [i, error] of ROUTE_ERRORS.entries()) {
        const code = [400, 403, 413, 429, 502, 503, 504][i % 7];
        const r = await ask(() => json({ error, provider: "local", attempts: 2, detail: "x" }, code));
        check(`3 ${code} "${error}": the route's own words, and its account of the call`, !r.ok && r.error === error && (r.meta as { attempts: number }).attempts === 2, JSON.stringify(r));
      }
      check("3 the refusal of a stranger is one of the route's words", ROUTE_ERRORS.includes("member not in the ensemble"));
      const foreign: [string, () => Response | Promise<Response>][] = [
        ["a 502 in the host's words", () => json({ errorType: "Error", error: "<b>sk-123</b> at 10.0.0.1" }, 502)],
        ["a 502 that is not JSON", () => json("<html>Bad gateway</html>", 502)],
        ["a 404 without a body", () => new Response(null, { status: 404 })],
        ["a 200 that is not JSON", () => json("<html>")],
        ["a 503 that is a list", () => json([1, 2], 503)],
        ["a 503 that is null", () => json(null, 503)],
        ["an error that is no text", () => json({ error: { toString: 1 } }, 500)],
        ["a connection that fails", () => Promise.reject(new TypeError("fetch failed: 10.0.0.1"))],
        ["a body that breaks off", () => new Response(new ReadableStream({ start: (c) => c.error(new Error("reset by 10.0.0.1")) }))],
      ];
      for (const [what, answer] of foreign) {
        const r = await ask(answer);
        check(`3 ${what}: the fixed words, nothing foreign`, !r.ok && r.error === "planner API unreachable", JSON.stringify(r));
      }
      check("3 any other 2xx is no answer", !(await ask(() => json({ result: MAPPING }, 202))).ok);
      for (const odd of ["null", "[]", "7", "{}"]) {
        const r = await ask(() => json(odd));
        check(`3 a 200 with ${odd}: handed on without a result, for the ensemble to refuse`, r.ok && r.result === undefined);
      }
      const ring: Record<string, unknown> = { ...MAP };
      ring.self = ring;
      const before = sent.length;
      check("3 a request that cannot be written is a failure, not a throw", !(await createMemberCall()(MEMBER, ring as unknown as PlannerRequest, never)).ok && sent.length === before);

      // The route's refusals of everyone, and a vendor's refusal of one.
      const other = { ...MEMBER, id: "model:claude", provider: "claude", place: 2 };
      const PARSE = { task: "parseObjective", objectiveText: "x", appName: "y" } satisfies PlannerRequest;
      const realNow = Date.now;
      for (const error of ["rate limit exceeded", "daily planner budget reached"]) {
        const call = createMemberCall();
        await ask(() => json({ error, retryAfterSeconds: 30 }, 429), call);
        const from = sent.length;
        const second = await call(other, structuredClone(MAP), never);
        check(`3 after "${error}" no further member of the job is asked, and each has the reason`, sent.length === from && !second.ok && second.error === error, JSON.stringify(second));
        check("3 the next job asks again", (await ask(() => json({ result: {} }), call, PARSE)).ok && sent.length === from + 1);
        check("3 another planner asks for itself", (await ask(() => json({ result: {} }))).ok && sent.length === from + 2);
        try {
          Date.now = () => realNow() + 29_000;
          const early = await call(other, MAP, never);
          Date.now = () => realNow() + 31_000;
          const late = await ask(() => json({ result: {} }), call, MAP, other);
          check("3 and so does the same job once the time the route gave is over", !early.ok && late.ok && sent.length === from + 3);
        } finally {
          Date.now = realNow;
        }
      }
      const undated = createMemberCall();
      await ask(() => json({ error: "rate limit exceeded" }, 429), undated);
      const count = sent.length;
      check("3 a refusal that gives no time holds as well", !(await undated(other, MAP, never)).ok && sent.length === count);
      for (const error of ROUTE_ERRORS.filter((e) => e !== "rate limit exceeded" && e !== "daily planner budget reached")) {
        const call = createMemberCall();
        await ask(() => json({ error }, 502), call);
        check(`3 "${error}" concerns that member: the others are asked`, (await ask(() => json({ result: {} }), call, MAP, other)).ok);
      }
    },
  );

  // A server that takes the request and never answers, and one that stops in the middle.
  const hanging = await startMock(() => ({ hang: true }));
  const controller = new AbortController();
  const pending = createMemberCall(`${hanging.baseUrl}/chat/completions`)(MEMBER, MAP, controller.signal);
  while (!hanging.requests.length) await new Promise((r) => setTimeout(r, 5));
  controller.abort();
  const given = await pending;
  for (let i = 0; i < 80 && !hanging.requests[0].abandoned; i++) await new Promise((r) => setTimeout(r, 25));
  check("3 a hang ends with the signal: a failure, and the request is given up", !given.ok && given.error === "planner API unreachable" && hanging.requests[0].abandoned, JSON.stringify(given));
  const count = hanging.requests.length;
  check("3 a signal that is aborted already sends nothing", !(await createMemberCall(`${hanging.baseUrl}/chat/completions`)(MEMBER, MAP, AbortSignal.abort())).ok && hanging.requests.length === count);
  await hanging.close();
}

// ─────────────── 4 Which planner ───────────────

const RULES = { configured: false, provider: "heuristic" };
const LOCAL = { configured: true, provider: "local", model: "org/small" };
const CLAUDE = { configured: true, provider: "claude", model: "claude-opus-5-6" };
const jobs = (model: PlannerStatus) => ({ parseObjective: model, mapFields: model, diagnose: model, composeAssistance: model });
const NONE: PlannerStatus = { ...RULES, jobs: jobs(RULES), models: [] };
const ONE: PlannerStatus = { ...CLAUDE, jobs: jobs(CLAUDE), models: [CLAUDE] };
const SEVERAL: PlannerStatus = { ...ONE, models: [CLAUDE, LOCAL], ensemble: [CLAUDE, LOCAL] };
/** Participants whom no job may ask. */
const CLOSED: PlannerStatus = { ...SEVERAL, jobs: { ...jobs(CLAUDE), parseObjective: RULES, mapFields: RULES } };
const HALF: PlannerStatus = { ...SEVERAL, jobs: { ...jobs(CLAUDE), mapFields: RULES } };
type Preference = SynformaSettings["plannerPreference"];

async function kinds() {
  const table: [string, PlannerStatus, Record<Preference, string>][] = [
    ["no model", NONE, { auto: "heuristic", heuristic: "heuristic", llm: "heuristic", ensemble: "ensemble" }],
    ["one model", ONE, { auto: "claude", heuristic: "heuristic", llm: "claude", ensemble: "ensemble" }],
    ["participants", SEVERAL, { auto: "ensemble", heuristic: "heuristic", llm: "claude", ensemble: "ensemble" }],
    ["participants, one of the two jobs left to the rules", HALF, { auto: "ensemble", heuristic: "heuristic", llm: "claude", ensemble: "ensemble" }],
    ["participants, both jobs left to the rules", CLOSED, { auto: "claude", heuristic: "heuristic", llm: "claude", ensemble: "ensemble" }],
    ["an empty list", { ...ONE, ensemble: [] }, { auto: "claude", heuristic: "heuristic", llm: "claude", ensemble: "ensemble" }],
    ["a list of the rules and of a model that is not configured", { ...ONE, ensemble: [RULES, { ...LOCAL, configured: false }] }, { auto: "claude", heuristic: "heuristic", llm: "claude", ensemble: "ensemble" }],
    ["participants, no list of jobs", { ...CLAUDE, ensemble: [LOCAL] }, { auto: "ensemble", heuristic: "heuristic", llm: "claude", ensemble: "ensemble" }],
    ["a status that could not be read", { configured: false, provider: "none" }, { auto: "heuristic", heuristic: "heuristic", llm: "heuristic", ensemble: "ensemble" }],
  ];
  for (const [what, s, wanted] of table) {
    const got = Object.fromEntries(Object.keys(wanted).map((p) => [p, resolvePlannerKind(p as Preference, s)]));
    check(`4 ${what}: what each preference gives`, same(got, wanted), JSON.stringify(got));
  }

  // A program that exists.
  const call = (over: Partial<PlannerCallRecord> = {}): PlannerCallRecord => ({ at: 5, task: "mapFields", provider: "local", model: "org/small", latencyMs: 1, ...over });
  const planned = (planner: Program["planner"], ...plannerCalls: PlannerCallRecord[]) =>
    ({ planner, plannerCalls, workflow: { changelog: [{ version: "1.0", at: 10, reason: "", source: "discovery" }] } }) as unknown as Program;
  const again = (program: Program, pref: Preference, s: PlannerStatus | null) => programPlannerKind(program, pref, s);
  const byEnsemble = planned("ensemble", call());
  check("4 a program of the ensemble is planned by it again while the server names participants", (["auto", "llm", "ensemble"] as const).every((p) => again(byEnsemble, p, SEVERAL) === "ensemble"));
  check("4 and while the settings ask for several readers, with or without a model", [NONE, ONE, CLOSED].every((s) => again(byEnsemble, "ensemble", s) === "ensemble"));
  check("4 otherwise by what the preference gives", again(byEnsemble, "auto", ONE) === "claude" && again(byEnsemble, "llm", ONE) === "claude" && again(byEnsemble, "auto", NONE) === "heuristic" && again(byEnsemble, "auto", CLOSED) === "claude");
  check("4 Heuristic only holds for it too, with or without a status", again(byEnsemble, "heuristic", SEVERAL) === "heuristic" && again(byEnsemble, "heuristic", null) === "heuristic");
  check("4 a program of one model stays with it", again(planned("open", call()), "auto", SEVERAL) === "open" && again(planned("open", call()), "ensemble", SEVERAL) === "open");
  const failedCall = call({ fallbackReason: "no answer in time" });
  check("4 an ensemble that agreed with the rules left \"heuristic\" behind: several readers again, also when the last one to be recorded had failed", [NONE, ONE, null].every((s) => again(planned("heuristic"), "ensemble", s) === "ensemble") && again(planned("heuristic", call(), failedCall), "auto", SEVERAL) === "ensemble" && again(planned("heuristic", call()), "auto", SEVERAL) === "ensemble");
  check("4 a program of the rules, never put to a model, stays with them under Automatic", again(planned("heuristic"), "auto", SEVERAL) === "heuristic");
  check("4 without participants a failed call still leaves a program to the rules", again(planned("heuristic", failedCall), "auto", ONE) === "heuristic" && again(planned("heuristic", call()), "auto", ONE) === "claude");
  check("4 without a status the program's own kind stands", again(byEnsemble, "auto", null) === "ensemble" && again(planned("heuristic"), "auto", null) === "heuristic");

  // What it is made of, and its name.
  const planner = createPlanner("ensemble", SEVERAL);
  const members = (p = planner) => p.takeEnsemble().members.map((m) => m.id);
  check("4 the ensemble: the rule readers, then the server's participants in its order", planner.kind === "ensemble" && same(members(), ["rules", "rules:names", "rules:options", "model:claude/claude-opus-5-6", "model:local/org/small"]), members().join());
  check("4 without a status, or a model: the three rule readers", [null, NONE, ONE].every((s) => same(members(createPlanner("ensemble", s)), ["rules", "rules:names", "rules:options"])));
  const decider = { name: "jev", lastError: null } as unknown as Decider;
  check("4 a decision model is one more reader", members(createPlanner("ensemble", ONE, { decider })).join() === "rules,rules:names,rules:options,decision" && !members(createPlanner("ensemble", ONE, { decider: null })).includes("decision"));
  const six: PlannerStatus = { ...ONE, ensemble: ["a", "b", "c", "d", "e", "f"].map((model) => ({ ...LOCAL, model })) };
  const number = (p: Parameters<typeof plannerLabel>) => plannerLabel(...p);
  check("4 the name says how many read", number(["ensemble", NONE]) === "Ensemble planner · 3 readers" && number(["ensemble", SEVERAL]) === `Ensemble planner · ${members().length} readers` && number(["ensemble", CLOSED]) === "Ensemble planner · 3 readers");
  check("4 a model listed twice reads once, and no more than five are asked", number(["ensemble", { ...ONE, ensemble: [LOCAL, LOCAL] }]) === "Ensemble planner · 4 readers" && number(["ensemble", six]) === "Ensemble planner · 8 readers");
  check("4 a number the caller counted comes first; without either there is none", number(["ensemble", SEVERAL, 4]) === "Ensemble planner · 4 readers" && number(["ensemble", null, 6]) === "Ensemble planner · 6 readers" && number(["ensemble"]) === "Ensemble planner");
  check("4 the names of the others are what they were, whatever the status lists", number(["claude", SEVERAL]) === "Claude planner · claude-opus-5-6" && number(["heuristic", SEVERAL]) === "Heuristic planner");
  const { plannerLabelFor } = await import("../components/demo/session/helpers");
  check("4 Mission Control: before a plan how many would read; of a plan no number taken from today's status", plannerLabelFor("ensemble", SEVERAL, null) === "Ensemble planner · 5 readers" && plannerLabelFor("ensemble", SEVERAL, byEnsemble) === "Ensemble planner");

  // The two other jobs go where they go without an ensemble.
  const DIAGNOSIS = { stepId: "s", barrier: "opportunity_visibility", confidence: 0.7, evidence: ["Not found."], alternatives: [] };
  const sent: Record<string, unknown>[] = [];
  const input = { step: { id: "s", title: "Fill", judgment: false, commit: false, requirementIds: [], actions: [] }, workflow: {}, requirements: [], signals: [] } as unknown as Parameters<RemotePlanner["diagnose"]>[0];
  await withFetch(
    async (_url, init) => (sent.push(JSON.parse(String(init.body)) as Record<string, unknown>), json({ result: DIAGNOSIS, provider: "local", model: "org/small" })),
    async () => {
      const mixed: PlannerStatus = { ...SEVERAL, jobs: { ...jobs(CLAUDE), diagnose: LOCAL, composeAssistance: RULES } };
      const p = createPlanner("ensemble", mixed);
      const waits: string[] = [];
      p.onWait = (w) => void waits.push(w?.kind ?? "-");
      check("4 kindFor: the ensemble for its two jobs, the status for the others", same(PLANNER_JOBS.map(({ id }) => p.kindFor(id)), ["ensemble", "ensemble", "open", "heuristic"]), PLANNER_JOBS.map(({ id }) => p.kindFor(id)).join());
      const diagnosis = await p.diagnose(input);
      const calls = p.takeCalls();
      check("4 diagnose is asked of its own model, as one request without a member", diagnosis.barrier === "opportunity_visibility" && sent.length === 1 && sent[0].task === "diagnose" && !("member" in sent[0]) && calls.length === 1 && calls[0].provider === "local" && same(waits, ["open", "-"]), JSON.stringify([sent, calls, waits]));
      await createPlanner("ensemble", NONE).diagnose(input);
      await createPlanner("ensemble", null).diagnose(input);
      check("4 without a model the rules do it and nothing is sent", sent.length === 1);
    },
  );
}

// ─────────────── 5 Whole plans ───────────────

const crm = loadDiscovered("crm");
const objective = { objectiveText: target.objective, appName: target.name };
/** The browser's fetch, answered by the route handlers; what it sent is kept. */
async function inBrowser<T>(work: (sent: Record<string, unknown>[]) => Promise<T>): Promise<T> {
  const sent: Record<string, unknown>[] = [];
  return withFetch(
    async (url, init) => {
      if (url !== "/api/planner") return realFetch(url, init);
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return POST(new Request("http://localhost/api/planner", { method: "POST", headers: HOME, body: init.body, signal: init.signal }));
    },
    () => work(sent),
  );
}
type Made = { planner: ReturnType<typeof createPlanner>; parsed: Program["parsed"]; workflow: NonNullable<Program["workflow"]> };
async function plan(planner: ReturnType<typeof createPlanner>): Promise<Made> {
  const parsed = await planner.parseObjective(objective);
  return { planner, parsed, workflow: await planner.inferWorkflow({ parsed, states: structuredClone(crm.states), graph: createGraph("g"), startUrl: target.baseUrl }) };
}

async function wholePlans() {
  const reading = await new HeuristicPlanner().parseObjective(objective);
  const rules = await plan(new HeuristicPlanner());
  /** Plays a model that reads what the rules read, and maps nothing. */
  const answer = (r: MockRequest, over: object = {}) => completion(/"mappings"/.test(JSON.stringify(r.body.response_format)) ? { mappings: [], stepModes: [] } : { ...reading, ...over });
  const mock = await startMock((r) => answer(r, { title: `Read by ${r.body.model}` }));
  const base = endpoints(mock.baseUrl);

  configure(base);
  const off = (await status()).parsed;
  const kind = resolvePlannerKind("auto", off);
  const [single, today] = await inBrowser(async (sent) => {
    const made = await plan(createPlanner(kind, off));
    const first = structuredClone(sent);
    const direct = await plan(new RemotePlanner("open", undefined, undefined, off.jobs));
    check("5 variable unset, default preference: one request a job, and none carries a member", kind === "open" && same(first.map((r) => r.task), ["parseObjective", "mapFields"]) && first.every((r) => !("member" in r)) && !mock.requests.some((r) => r.raw.includes("member")), JSON.stringify(first.map((r) => Object.keys(r))));
    check("5 the requests are those of the single-model planner, value for value", same(first, sent.slice(2)));
    return [made, direct];
  });
  check("5 and so are the reading, the plan, and what did the jobs", single.planner instanceof RemotePlanner && same([single.parsed, single.workflow.steps], [today.parsed, today.workflow.steps]) && PLANNER_JOBS.every(({ id }) => single.planner.kindFor!(id) === today.planner.kindFor!(id)) && single.parsed?.title === "Read by small");
  configure();
  const keyless = (await status()).parsed;
  const before = contacted.length;
  await inBrowser(async (sent) => {
    const made = await plan(createPlanner(resolvePlannerKind("auto", keyless), keyless));
    check("5 no model, default preference: the rules, and nothing is sent", made.planner instanceof HeuristicPlanner && sent.length === 0 && same(made.workflow.steps, rules.workflow.steps));
    const several = createPlanner("ensemble", keyless);
    const made2 = await plan(several);
    const report = several.takeEnsemble();
    check("5 no model, \"Several readers\": three readers plan, and nothing is sent", sent.length === 0 && report.members.length === 3 && report.budget.calls === 0 && made2.workflow.steps.length > 0 && several.takeCalls().length === 0);
  });
  check("5 nor does the server ask anybody", contacted.length === before);

  // Participants.
  const on = { ...base, PLANNER_ENSEMBLE: "local,gateway/org/extra" };
  configure(on);
  const several = (await status()).parsed;
  const beforeCalls = await usedToday();
  await inBrowser(async (sent) => {
    const planner = createPlanner("ensemble", several);
    const made = await plan(planner);
    const report = planner.takeEnsemble();
    check("5 two participants: each is asked each of the two jobs, by its place", resolvePlannerKind("auto", several) === "ensemble" && same(sent.map((r) => `${r.task} ${r.member}`).sort(), ["mapFields gateway#2", "mapFields local#1", "parseObjective gateway#2", "parseObjective local#1"]), JSON.stringify(sent.map((r) => r.member)));
    check("5 both answer, the records have their places and the names they answered under, and the plan is the rules' plan", report.members.slice(3).every((m) => m.jobs.parseObjective?.status === "answered" && m.jobs.mapFields?.status === "answered") && same(planner.takeCalls().map((c) => `${c.task} ${c.provider}#${c.place} ${c.model} ${c.modelReported} ${c.inputTokens} ${c.fallbackReason}`), ["parseObjective", "mapFields"].flatMap((t) => [`${t} local#1 undefined mock-reported 1000 undefined`, `${t} gateway#2 undefined mock-reported 1000 undefined`])) && same(made.workflow.steps, rules.workflow.steps), JSON.stringify(report.members));
    check("5 four calls in the day's budget, and the vendor is sent no word of a member", (await usedToday()).calls - beforeCalls.calls === 4 && !mock.requests.some((r) => /"member"|gateway[/#]/.test(r.raw)));
  });
  await inBrowser(async (sent) => {
    // The server lost a participant since the status was read.
    configure({ ...on, PLANNER_ENSEMBLE: "local" });
    const planner = createPlanner("ensemble", several);
    await plan(planner);
    const gone = planner.takeEnsemble().members.find((m) => m.provider === "gateway")!;
    check("5 a participant the server no longer has is that member's failure, in the route's words", sent.length === 4 && gone.jobs.mapFields?.status === "failed" && gone.jobs.mapFields.reason === "member not in the ensemble" && planner.takeEnsemble().members[3].jobs.mapFields?.status === "answered", JSON.stringify(gone));
  });
  configure({ ...on, [ROUTE_VARIABLES.mapFields]: "rules" });
  const half = (await status()).parsed;
  await inBrowser(async (sent) => {
    const planner = createPlanner("ensemble", half);
    await plan(planner);
    check("5 a job left to the rules is sent for no member", same([...new Set(sent.map((r) => r.task))], ["parseObjective"]) && planner.takeEnsemble().members[3].jobs.mapFields?.reason === "job left to the rules");
  });

  // A ruling given to createPlanner reaches the plan. The CRM's default objective has one dispute among the rule readers.
  const open = createPlanner("ensemble", null);
  await plan(open);
  const [dispute] = open.takeEnsemble().disputes;
  const ruling: Ruling = { itemId: dispute.itemId, answer: null, among: dispute.options.map((o) => o.answer), by: "Ada", at: 1 };
  const ruled = createPlanner("ensemble", null, { rulings: [ruling] });
  await plan(ruled);
  check("5 rulings handed to createPlanner hold", open.takeEnsemble().rulingsApplied.length === 0 && same(ruled.takeEnsemble().rulingsApplied, [dispute.itemId]) && ruled.takeEnsemble().disputes.length === 0);
  await mock.close();
}

// ─────────────── 6 Stored settings ───────────────

async function settings() {
  const { useSynforma } = await import("../lib/synforma/store");
  const settings = () => useSynforma.getState().settings;
  check("6 the default preference is still Automatic", settings().plannerPreference === "auto");
  useSynforma.getState().setSettings({ plannerPreference: "ensemble" });
  check("6 \"ensemble\" is stored in the same place, under the same version", same((({ state, version }) => [state.settings.plannerPreference, version])(JSON.parse(kept.get(KEY)!) as { state: { settings: SynformaSettings }; version: number }), ["ensemble", 0]));
  const load = async (stored: Record<string, unknown>) => {
    kept.set(KEY, JSON.stringify({ state: { settings: stored }, version: 0 }));
    await useSynforma.persist.rehydrate();
    return settings();
  };
  check("6 and is read back", (await load({ plannerPreference: "ensemble" })).plannerPreference === "ensemble");
  for (const [stored, wanted] of [["auto", "auto"], ["heuristic", "heuristic"], ["llm", "llm"], ["gemini", "llm"]]) {
    const s = await load({ plannerPreference: stored, hesitationThresholdMs: 3_000 });
    check(`6 settings stored earlier with "${stored}" load as before`, s.plannerPreference === wanted && s.hesitationThresholdMs === 3_000 && s.decisionPreference === "auto");
  }
  check("6 and so do settings without a preference", (await load({ hesitationThresholdMs: 3_000 })).plannerPreference === "auto");

  // Whoever ruled in an exported program is not the person who imports it.
  const ruling = { itemId: "mapping:r1", answer: null, among: [], by: "you", at: 5, about: "x" };
  const store = () => useSynforma.getState();
  store().upsertProgram({ id: "p", title: "t", objectiveText: "o", rulings: [ruling, 7], accepted: { reader: "local · a", requirements: [], by: "you", at: 5, about: "o" } } as unknown as Program);
  store().upsertProgram({ id: "q", title: "t", objectiveText: "o" } as unknown as Program);
  const file = store().exportJSON();
  check("7 in this browser a ruling stays the person's", !/imported/.test(file));
  store().importJSON(file);
  check("7 after an import every ruling is marked as the file's, and one that cannot be read stays there", same(store().programs.p.rulings, [{ ...ruling, imported: true }, 7]) && store().programs.q.rulings === undefined && store().programs.p.accepted?.imported === true && !("accepted" in store().programs.q), JSON.stringify(store().programs.p.rulings));
  store().resetAll();
}

(async () => {
  const mock = await startMock();
  await variable();
  await route(mock);
  await memberCall();
  await kinds();
  await wholePlans();
  await settings();
  check("no request left this machine", contacted.every((url) => new URL(url).hostname === "127.0.0.1"));
  await mock.close();
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
