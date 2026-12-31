/**
 * Planner provider check (no real key needed). Run from synforma/:
 *   npx --yes tsx@4 verify/provider.spec.ts
 * Verifies: every task schema survives the structure-only conversion for Claude's
 * structured outputs; a bad Anthropic key maps to a ProviderError of kind "auth"
 * without leaking the key; the registry prefers Claude, honours PLANNER_PROVIDER,
 * and reports "heuristic" when no key is set; OpenAI and Grok register in order and
 * pin, and the OpenAI-compatible provider sends chat completions with a JSON-schema
 * response format (reasoning effort on gpt-5 / o-series / reasoning Grok models) and
 * maps 401, 429, refusals, cut-offs and fenced replies without leaking the key; the Claude
 * request carries only the fields the current model accepts, its stop reasons are read before its
 * content, and every provider reports the model and token counts from the vendor's own fields.
 */
import { RESPONSE_JSON_SCHEMAS } from "../lib/synforma/planner/server/prompts";
import { GeminiProvider } from "../lib/synforma/planner/server/gemini-provider";
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL, toOutputSchema } from "../lib/synforma/planner/server/anthropic-provider";
import { ProviderError } from "../lib/synforma/planner/server/provider";
import { OpenAICompatibleProvider } from "../lib/synforma/planner/server/openai-compatible-provider";

const VALUE = ["minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems", "pattern", "format"];
function scan(node: unknown, path: string, out: string[]) {
  if (Array.isArray(node)) return node.forEach((n, i) => scan(n, `${path}[${i}]`, out));
  if (typeof node !== "object" || node === null) return;
  const o = node as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (VALUE.includes(k)) out.push(`${path}.${k}`);
    if (o.type === "object" && o.properties && o.additionalProperties !== false) out.push(`${path} open object`);
    scan(o[k], `${path}.${k}`, out);
  }
}
for (const [task, schema] of Object.entries(RESPONSE_JSON_SCHEMAS)) {
  const before: string[] = []; scan(schema, task, before);
  const after: string[] = []; scan(toOutputSchema(schema), task, after);
  console.log(`schema ${task}: constraints before=${before.length} after=${after.length} keys=${Object.keys((toOutputSchema(schema).properties ?? {}) as object).join(",")}`);
}

async function main() {
  const fakeKey = "sk-ant-FAKEKEY-abcdefghijklmnopqrstuvwxyz0123456789";
  const p = new AnthropicProvider(fakeKey);
  console.log("provider", p.name, p.model);
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 15000);
  try {
    await p.generateJSON({ system: "Return JSON.", user: "Return {\"ok\":true}", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }, signal: ac.signal });
    console.log("UNEXPECTED success");
  } catch (e) {
    const err = e as ProviderError;
    console.log("error kind:", err instanceof ProviderError ? err.kind : "not ProviderError", "| message:", String(err.message).slice(0, 120));
    console.log("key leaked:", String(err.message).includes(fakeKey) || String(err.message).includes("FAKEKEY"));
  } finally { clearTimeout(t); }

  process.env.ANTHROPIC_API_KEY = fakeKey; process.env.GEMINI_API_KEY = "gemini-fake-key-1234567890";
  const { describeProvider } = await import("../lib/synforma/planner/server/index");
  console.log("both keys ->", JSON.stringify(describeProvider()));
  process.env.PLANNER_PROVIDER = "gemini";
  console.log("pinned gemini ->", JSON.stringify(describeProvider()));
  process.env.PLANNER_PROVIDER = ""; process.env.ANTHROPIC_API_KEY = "";
  console.log("gemini only ->", JSON.stringify(describeProvider()));
  process.env.GEMINI_API_KEY = "";
  console.log("no keys ->", JSON.stringify(describeProvider()));

  // OpenAI and Grok: the registry order and the pins, then the OpenAI-compatible provider against a fake endpoint.
  let failed = 0;
  const check = (name: string, ok: boolean, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failed += 1; };
  process.env.OPENAI_API_KEY = "sk-openai-FAKE-0123456789abcdef"; process.env.XAI_API_KEY = "xai-FAKE-0123456789abcdef";
  check("OpenAI and Grok keys → OpenAI first, gpt-5-mini", JSON.stringify(describeProvider()) === JSON.stringify({ configured: true, provider: "openai", model: "gpt-5-mini" }), JSON.stringify(describeProvider()));
  process.env.PLANNER_PROVIDER = "grok";
  check("PLANNER_PROVIDER=grok pins Grok, grok-4-fast-non-reasoning", JSON.stringify(describeProvider()) === JSON.stringify({ configured: true, provider: "grok", model: "grok-4-fast-non-reasoning" }), JSON.stringify(describeProvider()));
  process.env.XAI_MODEL = "grok-4-fast-reasoning";
  check("XAI_MODEL overrides the Grok model", describeProvider().model === "grok-4-fast-reasoning");
  process.env.PLANNER_PROVIDER = ""; process.env.OPENAI_API_KEY = ""; process.env.XAI_API_KEY = ""; process.env.XAI_MODEL = "";
  process.env.GROK_API_KEY = "grok-FAKE-0123456789abcdef";
  check("GROK_API_KEY is accepted as the xAI key", describeProvider().provider === "grok");
  process.env.GROK_API_KEY = "";
  process.env.ANTHROPIC_API_KEY = fakeKey; process.env.OPENAI_API_KEY = "sk-openai-FAKE-0123456789abcdef";
  check("Claude stays first when both Claude and OpenAI keys are set", describeProvider().provider === "claude");
  process.env.PLANNER_PROVIDER = "openai";
  check("PLANNER_PROVIDER=openai pins OpenAI over Claude", describeProvider().provider === "openai");
  process.env.PLANNER_PROVIDER = ""; process.env.ANTHROPIC_API_KEY = ""; process.env.OPENAI_API_KEY = "";

  const calls: { url: string; body: Record<string, unknown>; auth: string }[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const make = (model: string, name = "openai", vendor = "OpenAI", baseUrl = "https://api.openai.com/v1", handler: (url: string) => Response = () => json(200, { model: "gpt-5-mini-reported", usage: { prompt_tokens: 11, completion_tokens: 7 }, choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }] })) =>
    new OpenAICompatibleProvider({ name, vendor, apiKey: "sk-openai-FAKE-0123456789abcdef", model, baseUrl, fetchImpl: (async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(String(init.body)), auth: String((init.headers as Record<string, string>).authorization) }); return handler(url); }) as unknown as typeof fetch });
  const schema = { type: "object", properties: { ok: { type: "boolean" }, n: { type: "number", minimum: 1 } }, required: ["ok"] };
  const out = await make("gpt-5-mini").generateJSON({ system: "sys", user: "usr", schema });
  const req = calls[0];
  check("OpenAI: chat completions with system + user, a json_schema response format and the structure-only schema", req.url === "https://api.openai.com/v1/chat/completions" && (req.body.messages as { role: string }[]).map((m) => m.role).join(",") === "system,user" && (req.body.response_format as { type: string; json_schema: { schema: { properties: { n: Record<string, unknown> }; additionalProperties: boolean } } }).type === "json_schema" && (req.body.response_format as { json_schema: { schema: { properties: { n: Record<string, unknown> } } } }).json_schema.schema.properties.n.minimum === undefined && (req.body.response_format as { json_schema: { schema: { additionalProperties: boolean } } }).json_schema.schema.additionalProperties === false, JSON.stringify(req.body.response_format).slice(0, 160));
  check("OpenAI: a gpt-5 model takes low reasoning effort and max_completion_tokens, no temperature", req.body.reasoning_effort === "low" && typeof req.body.max_completion_tokens === "number" && req.body.temperature === undefined);
  check("OpenAI: the parsed JSON comes back", JSON.stringify(out.value) === '{"ok":true}');
  check("OpenAI: the reported model and token counts come back", out.modelReported === "gpt-5-mini-reported" && out.usage?.inputTokens === 11 && out.usage?.outputTokens === 7, JSON.stringify(out));
  await make("grok-4-fast-non-reasoning", "grok", "xAI", "https://api.x.ai/v1").generateJSON({ system: "sys", user: "usr", schema });
  const req2 = calls[1];
  check("Grok: xAI's endpoint, a non-reasoning model takes temperature 0.2 and max_tokens", req2.url === "https://api.x.ai/v1/chat/completions" && req2.body.temperature === 0.2 && typeof req2.body.max_tokens === "number" && req2.body.reasoning_effort === undefined && req2.auth.startsWith("Bearer "));
  await make("grok-4-fast-reasoning", "grok", "xAI", "https://api.x.ai/v1").generateJSON({ system: "sys", user: "usr", schema });
  check("Grok: a reasoning model takes low reasoning effort", calls[2].body.reasoning_effort === "low");
  try {
    await make("gpt-5-mini", "openai", "OpenAI", "https://api.openai.com/v1", () => json(401, { error: { message: "Incorrect API key provided: sk-openai-FAKE-0123456789abcdef" } })).generateJSON({ system: "s", user: "u", schema });
    check("OpenAI 401 → auth", false);
  } catch (e) {
    check("OpenAI 401 → ProviderError auth, key never in the message", e instanceof ProviderError && e.kind === "auth" && !e.message.includes("FAKE"), String((e as Error).message));
  }
  try {
    await make("gpt-5-mini", "openai", "OpenAI", "https://api.openai.com/v1", () => json(429, { error: { message: "rate limit for key sk-openai-FAKE-0123456789abcdef" } })).generateJSON({ system: "s", user: "u", schema });
    check("OpenAI 429 → transport", false);
  } catch (e) {
    check("OpenAI 429 → transport with the key redacted", e instanceof ProviderError && e.kind === "transport" && e.rateLimited && !e.message.includes("FAKE") && /429/.test(e.message), String((e as Error).message));
  }
  try {
    await make("gpt-5-mini", "openai", "OpenAI", "https://api.openai.com/v1", () => json(200, { choices: [{ message: { refusal: "no" }, finish_reason: "stop" }] })).generateJSON({ system: "s", user: "u", schema });
    check("a refusal → output error", false);
  } catch (e) {
    check("a refusal → output error", e instanceof ProviderError && e.kind === "output" && /declined/.test(e.message));
  }
  try {
    await make("gpt-5-mini", "openai", "OpenAI", "https://api.openai.com/v1", () => json(200, { choices: [{ message: { content: '{"ok":' }, finish_reason: "length" }] })).generateJSON({ system: "s", user: "u", schema });
    check("a cut-off reply → output error", false);
  } catch (e) {
    check("a cut-off reply → output error", e instanceof ProviderError && e.kind === "output" && /cut off/.test(e.message));
  }
  const fenced = await make("gpt-5-mini", "openai", "OpenAI", "https://api.openai.com/v1", () => json(200, { choices: [{ message: { content: "```json\n{\"ok\":false}\n```" }, finish_reason: "stop" }] })).generateJSON({ system: "s", user: "u", schema });
  check("a fenced reply is unwrapped", JSON.stringify(fenced.value) === '{"ok":false}');
  check("a vendor that reports no usage leaves it absent, never zero", fenced.usage === undefined && fenced.modelReported === undefined);

  // Claude: the request, the stop reasons, usage, and the fallback switch.
  const claudeCalls: { body: Record<string, unknown>; beta: string }[] = [];
  const message = (over: Record<string, unknown>) => ({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: '{"ok":true}', citations: null }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 21, output_tokens: 9 }, ...over });
  const claude = (reply: Record<string, unknown>, options: { fallbacks?: boolean } = {}) =>
    new AnthropicProvider(fakeKey, undefined, {
      ...options,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        claudeCalls.push({ body: JSON.parse(String(init?.body)), beta: new Headers(init?.headers).get("anthropic-beta") ?? "" });
        return json(200, reply);
      }) as typeof fetch,
    });
  const ask = { system: "sys", user: "usr", schema };
  const answer = await claude(message({ model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text: "partial", citations: null }, { type: "text", text: '{"ok":true}', citations: null }] })).generateJSON(ask);
  check("Claude: the last text block is the answer; model and tokens are the vendor's", JSON.stringify(answer) === JSON.stringify({ value: { ok: true }, modelReported: "claude-opus-5-5", usage: { inputTokens: 21, outputTokens: 9 } }), JSON.stringify(answer));
  const sent = claudeCalls[0];
  const config = sent.body.output_config as { effort: string; format: { type: string } };
  check("Claude: the default model is claude-opus-5-6, at low effort, with a json_schema format", DEFAULT_ANTHROPIC_MODEL === "claude-opus-5-6" && sent.body.model === "claude-opus-5-6" && config.effort === "low" && config.format.type === "json_schema");
  check("Claude: no field the model rejects is sent", ["thinking", "temperature", "top_p", "top_k", "tool_choice"].every((k) => !(k in sent.body)) && (sent.body.messages as { role: string }[]).every((m) => m.role === "user"), Object.keys(sent.body).join(","));
  check("Claude: refusal fallbacks are on by default, with their beta header", sent.body.fallbacks === "default" && sent.beta === "server-side-fallback-2026-07-01", sent.beta);
  await claude(message({}), { fallbacks: false }).generateJSON(ask);
  check("Claude: with fallbacks off neither the parameter nor the header is sent", !("fallbacks" in claudeCalls[1].body) && claudeCalls[1].beta === "", claudeCalls[1].beta);
  for (const [stop, wanted, retryable] of [["refusal", /declined/, false], ["max_tokens", /cut off/, false], ["schema_enforcement_failed", /never matched/, true]] as const) {
    try {
      await claude(message({ stop_reason: stop })).generateJSON(ask);
      check(`Claude: ${stop} → output error`, false, "content was used");
    } catch (e) {
      check(`Claude: ${stop} → output error${retryable ? ", retryable" : ", not retryable"}, usage kept, although the content parses`, e instanceof ProviderError && e.kind === "output" && wanted.test(e.message) && e.retryable === retryable && e.usage?.inputTokens === 21, String((e as Error).message));
    }
  }
  // A call that fell back: the top-level counts are the fallback's alone, iterations lists both attempts.
  const attempts = [{ type: "message", model: "claude-opus-5-6", input_tokens: 1000, output_tokens: 700 }, { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 1000, output_tokens: 50 }];
  const fellBack = await claude(message({ usage: { input_tokens: 1000, output_tokens: 50, iterations: attempts } })).generateJSON(ask);
  check("Claude: after a refusal fallback the declined attempt's tokens count too", fellBack.usage?.inputTokens === 2000 && fellBack.usage.outputTokens === 750, JSON.stringify(fellBack.usage));
  for (const iterations of [null, []]) check(`Claude: iterations ${JSON.stringify(iterations)} → the top-level counts`, JSON.stringify((await claude(message({ usage: { input_tokens: 21, output_tokens: 9, iterations } })).generateJSON(ask)).usage) === '{"inputTokens":21,"outputTokens":9}');

  // A rate limit: once, at once, whatever Retry-After says.
  let asked = 0;
  const limited = new AnthropicProvider(fakeKey, undefined, { fetchImpl: (async () => { asked += 1; return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "30" } }); }) as typeof fetch });
  const started = Date.now();
  const refusal = await limited.generateJSON({ ...ask, signal: AbortSignal.timeout(3_000) }).then(() => null, (e: unknown) => e);
  check("Claude 429 → a rate limit at once, not a timeout, and no retry in the SDK", refusal instanceof ProviderError && refusal.rateLimited && refusal.refusedByVendor && refusal.kind === "transport" && asked === 1 && Date.now() - started < 1_000, `${asked} request(s), ${Date.now() - started} ms, ${String(refusal)}`);
  check("which errors used nothing: a rejected key, no access, no such model, too large, rate limit, overload; not a 400 or 422, which can follow a run", [401, 402, 403, 404, 413, 429, 529].every((status) => new ProviderError("x", "transport", { status }).refusedByVendor) && ![400, 408, 422, 500, 504, undefined].some((status) => new ProviderError("x", "transport", { status }).refusedByVendor));

  const realFetch = globalThis.fetch;
  process.env.ANTHROPIC_API_KEY = fakeKey;
  const { getProvider } = await import("../lib/synforma/planner/server/index");
  for (const [value, expected] of [["", true], ["off", false]] as const) {
    process.env.ANTHROPIC_FALLBACKS = value;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => { claudeCalls.push({ body: JSON.parse(String(init?.body)), beta: "" }); return json(200, message({})); }) as typeof fetch;
    await getProvider()!.generateJSON(ask);
    check(`ANTHROPIC_FALLBACKS=${value || "(unset)"} → fallbacks ${expected ? "on" : "off"}`, "fallbacks" in claudeCalls.at(-1)!.body === expected);
  }

  globalThis.fetch = (async () => json(200, { modelVersion: "gemini-reported", usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, thoughtsTokenCount: 4 }, candidates: [{ content: { role: "model", parts: [{ text: '{"ok":true}' }] }, finishReason: "STOP" }] })) as typeof fetch;
  const gemini = await new GeminiProvider("gemini-fake-key-1234567890").generateJSON(ask);
  globalThis.fetch = (async () => json(429, { error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } })) as typeof fetch;
  const geminiLimit = await new GeminiProvider("gemini-fake-key-1234567890").generateJSON(ask).then(() => null, (e: unknown) => e);
  check("Gemini 429 → a rate limit", geminiLimit instanceof ProviderError && geminiLimit.rateLimited, String(geminiLimit));
  globalThis.fetch = realFetch;
  check("Gemini: the reported model and token counts come back, thinking counted as output", JSON.stringify(gemini) === JSON.stringify({ value: { ok: true }, modelReported: "gemini-reported", usage: { inputTokens: 5, outputTokens: 7 } }), JSON.stringify(gemini));
  console.log(failed ? `\nFAIL ${failed}` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
}
main();
