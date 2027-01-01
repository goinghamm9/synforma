import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from "../../planner/server/anthropic-provider";
import { DEFAULT_GEMINI_MODEL, GeminiProvider } from "../../planner/server/gemini-provider";
import { DEFAULT_OPENAI_MODEL, DEFAULT_XAI_MODEL, OPENAI_API_BASE, OpenAICompatibleProvider, XAI_API_BASE, type StructuredOutput } from "../../planner/server/openai-compatible-provider";
import type { LLMProvider } from "../../planner/server/provider";
import { isModelId, isOwnHostOrKey } from "./model-id";
import { isSecret, shownName } from "./secrets";

/**
 * Every model the server can call. Server only.
 *
 * Four frontier providers, tried in this order when several keys are set: Claude (ANTHROPIC_API_KEY), OpenAI
 * (OPENAI_API_KEY), Gemini (GEMINI_API_KEY) and Grok (XAI_API_KEY or GROK_API_KEY). After them the named endpoints:
 * any server that speaks OpenAI's chat completions, listed in MODEL_ENDPOINTS and described by
 * MODEL_ENDPOINT_<NAME>_BASE_URL, _MODEL, _API_KEY and _STRUCTURED_OUTPUT.
 *
 * A model behind an OpenAI-compatible API needs configuration only. To add a vendor with an API of its own, implement
 * `LLMProvider` in planner/server/<vendor>-provider.ts and add the vendor to FRONTIER below. Prompts, protocol and the
 * route handler do not change.
 *
 * The environment is read at request time. Keys and addresses stay in this process: they are never logged and never
 * returned to the client.
 */

export interface ModelRef {
  provider: string;
  /** Overrides the configured model. */
  model?: string;
}

const env = (name: string) => (process.env[name] ?? "").trim();

// ─────────────────────────── Provider cache ───────────────────────────

const MAX_CACHED = 32;
const cache = new Map<string, LLMProvider>();

interface CacheKey {
  provider: string;
  model: string;
  key?: string;
  baseUrl?: string;
  structuredOutput?: StructuredOutput;
  fallbacks?: boolean;
}

function cachedProvider({ provider, model, key = "", baseUrl, structuredOutput, fallbacks }: CacheKey, make: () => LLMProvider): LLMProvider {
  // The whole key, so that a changed key never meets a provider that holds the old one. The provider in the same entry holds it too.
  const id = JSON.stringify([provider, model, baseUrl ?? null, structuredOutput ?? null, fallbacks ?? null, key]);
  let p = cache.get(id);
  if (!p) {
    p = make();
    cache.set(id, p);
    // A Map keeps insertion order, so the first key is the oldest.
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  }
  return p;
}

/** A cached provider outlives a replaced global fetch, so fetch is looked up at each call. */
const currentFetch: typeof fetch = (input, init) => fetch(input, init);

// ─────────────────────────── Frontier providers ───────────────────────────

/** In default order. Each returns null without a key. */
const FRONTIER: Record<string, (model?: string) => LLMProvider | null> = {
  claude: (override) => {
    const key = env("ANTHROPIC_API_KEY");
    if (!key) return null;
    const model = override || env("ANTHROPIC_MODEL") || DEFAULT_ANTHROPIC_MODEL;
    const fallbacks = env("ANTHROPIC_FALLBACKS").toLowerCase() !== "off";
    return cachedProvider({ provider: "claude", model, key, fallbacks }, () => new AnthropicProvider(key, model, { fallbacks, fetchImpl: currentFetch }));
  },
  openai: (override) => {
    const key = env("OPENAI_API_KEY");
    if (!key) return null;
    const model = override || env("OPENAI_MODEL") || DEFAULT_OPENAI_MODEL;
    const baseUrl = env("OPENAI_BASE_URL") || OPENAI_API_BASE;
    return cachedProvider({ provider: "openai", model, key, baseUrl }, () => new OpenAICompatibleProvider({ name: "openai", vendor: "OpenAI", apiKey: key, model, baseUrl, fetchImpl: currentFetch }));
  },
  gemini: (override) => {
    const key = env("GEMINI_API_KEY");
    if (!key) return null;
    const model = override || env("GEMINI_MODEL") || DEFAULT_GEMINI_MODEL;
    return cachedProvider({ provider: "gemini", model, key }, () => new GeminiProvider(key, model));
  },
  grok: (override) => {
    const key = (process.env.XAI_API_KEY || process.env.GROK_API_KEY || "").trim();
    if (!key) return null;
    const model = override || (process.env.XAI_MODEL || process.env.GROK_MODEL || "").trim() || DEFAULT_XAI_MODEL;
    const baseUrl = env("XAI_BASE_URL") || XAI_API_BASE;
    return cachedProvider({ provider: "grok", model, key, baseUrl }, () => new OpenAICompatibleProvider({ name: "grok", vendor: "xAI", apiKey: key, model, baseUrl, fetchImpl: currentFetch }));
  },
};

const ALIASES = new Map([["anthropic", "claude"], ["xai", "grok"]]);

/** Lower case, with the vendor names people also use mapped to the provider's. */
export function canonicalProvider(name: string): string {
  const lower = name.trim().toLowerCase();
  return ALIASES.get(lower) ?? lower;
}

// ─────────────────────────── Named endpoints ───────────────────────────

interface Endpoint {
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  structuredOutput: StructuredOutput;
}

const ENDPOINT_NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
/** Provider names, their aliases, and words the interface or a route already uses for something else. */
const RESERVED_NAMES = new Set(["claude", "anthropic", "openai", "gemini", "grok", "xai", "jev", "heuristic", "rules", "none", "open"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const warned = new Set<string>();

/** Once per process. The message names a variable, or a place in one, and never a value, which can be a key pasted into the wrong place. */
export function warnOnce(message: string) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[synforma] ${message}`);
}

/** The usable endpoints in listed order. A bad entry is left out and the others keep working. */
function endpoints(): Endpoint[] {
  const found = new Map<string, Endpoint>();
  const seen = new Set<string>();
  env("MODEL_ENDPOINTS").split(",").forEach((entry, i) => {
    const name = entry.trim();
    if (!name) return;
    const skip = (problem: string) => warnOnce(`${problem}; endpoint left out`);
    if (!ENDPOINT_NAME_RE.test(name)) return skip(`MODEL_ENDPOINTS: entry ${i + 1} is not a valid name`);
    if (RESERVED_NAMES.has(name)) return skip(`MODEL_ENDPOINTS: entry ${i + 1} is a reserved name`);
    if (seen.has(name)) return skip(`MODEL_ENDPOINTS: entry ${i + 1} repeats an earlier name`);
    seen.add(name);

    const prefix = `MODEL_ENDPOINT_${name.replaceAll("-", "_").toUpperCase()}`;
    // Without any variable of its own the name can be anything, a key included, so it is not repeated.
    if (!["_BASE_URL", "_MODEL", "_API_KEY", "_STRUCTURED_OUTPUT"].some((suffix) => env(prefix + suffix))) return skip(`MODEL_ENDPOINTS: entry ${i + 1} has no _BASE_URL and no _MODEL`);
    const apiKey = env(`${prefix}_API_KEY`) || undefined;
    const model = env(`${prefix}_MODEL`);
    const structuredOutput = env(`${prefix}_STRUCTURED_OUTPUT`) || "json_schema";
    const address = env(`${prefix}_BASE_URL`);
    if (!address) return skip(`${prefix}_BASE_URL is not set`);
    const url = URL.canParse(address) ? new URL(address) : null;
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return skip(`${prefix}_BASE_URL is not an http or https address`);
    // The raw text is checked too: a bare "?" or "#" leaves no trace in the parsed parts and would swallow the path.
    if (url.username || url.password || /[?#]/.test(address)) return skip(`${prefix}_BASE_URL must hold no user name, password, query or fragment`);
    if (apiKey && url.protocol !== "https:" && !LOCAL_HOSTS.has(url.hostname)) return skip(`${prefix}_BASE_URL must be https, because ${prefix}_API_KEY is set`);
    if (!model) return skip(`${prefix}_MODEL is not set`);
    if (!isModelId(model)) return skip(`${prefix}_MODEL is not a model id`);
    if (isOwnHostOrKey(model, { baseUrl: url.href, apiKey })) return skip(`${prefix}_MODEL holds the endpoint's own host or API key`);
    if (structuredOutput !== "json_schema" && structuredOutput !== "json_object") return skip(`${prefix}_STRUCTURED_OUTPUT is neither json_schema nor json_object`);
    found.set(name, { name, baseUrl: url.href, model, apiKey, structuredOutput });
  });
  return [...found.values()];
}

function endpointProvider(endpoint: Endpoint, override?: string): LLMProvider {
  const { name, baseUrl, apiKey, structuredOutput } = endpoint;
  const model = override || endpoint.model;
  return cachedProvider({ provider: name, model, key: apiKey, baseUrl, structuredOutput }, () => new OpenAICompatibleProvider({ name, vendor: name, apiKey, model, baseUrl, structuredOutput, isEndpoint: true, fetchImpl: currentFetch }));
}

// ─────────────────────────── Lookup ───────────────────────────

/** The provider with its configured model, or null when a key or a token stands where the model belongs, whichever variable it came from. The warning names the provider and not the value. */
function usable(provider: LLMProvider | null): LLMProvider | null {
  if (!provider || !isSecret(provider.model)) return provider;
  warnOnce(`what is set as the model of ${provider.name} is a key or a token; the provider is left out`);
  return null;
}

/** What is built in is public, whatever else this server is configured with. */
const BUILT_IN = new Set([DEFAULT_ANTHROPIC_MODEL, DEFAULT_OPENAI_MODEL, DEFAULT_GEMINI_MODEL, DEFAULT_XAI_MODEL]);

/**
 * The name of a provider's model for a browser that has had no answer from it: given only when the id is one that this code
 * ships. What else stands in a variable can be anything, and no form tells a key from a name. Where it could not be shown
 * after an answer either, a warning says whose it is, and not what it is.
 */
export function modelShown({ name, model }: Pick<LLMProvider, "name" | "model">): string | undefined {
  if (BUILT_IN.has(model)) return model;
  if (shownName(model) === undefined) warnOnce(`the model set for ${name} has not the form of a model's name, or is part of another setting; it is used, and its name is withheld`);
  return undefined;
}

/**
 * The names of an answer for a browser. An endpoint that served a request under a name vouches that the text is one, so
 * that name is given; the configured one only when it is that very name, or ships with the code. All that withholds a name
 * still does (./secrets.ts).
 */
export function modelAnswered(provider: Pick<LLMProvider, "name" | "model">, reported: string | undefined): { model?: string; modelReported?: string } {
  const served = reported !== undefined && BUILT_IN.has(reported) ? reported : shownName(reported);
  const model = modelShown(provider) ?? (reported === provider.model ? served : undefined);
  return { ...(model !== undefined && { model }), ...(served !== undefined && { modelReported: served }) };
}

/** The provider a name stands for, or null when it is unknown or not configured, or the model is a key or the endpoint's own host and no model. */
export function providerFor(ref: ModelRef): LLMProvider | null {
  const name = canonicalProvider(ref.provider);
  if (ref.model && isSecret(ref.model)) return null;
  if (Object.hasOwn(FRONTIER, name)) return usable(FRONTIER[name](ref.model));
  const endpoint = endpoints().find((e) => e.name === name);
  return endpoint && !(ref.model && isOwnHostOrKey(ref.model, endpoint)) ? usable(endpointProvider(endpoint, ref.model)) : null;
}

/** Every configured provider with its configured model, in default order. */
function available(): LLMProvider[] {
  return [...Object.values(FRONTIER).map((make) => make()), ...endpoints().map((e) => endpointProvider(e))].map(usable).filter((p) => p !== null);
}

/** The provider PLANNER_PROVIDER pins (null when that one is unknown or not configured), else the first configured. */
export function defaultProvider(): LLMProvider | null {
  const pinned = env("PLANNER_PROVIDER");
  return pinned ? providerFor({ provider: pinned }) : (available()[0] ?? null);
}

/** As they were configured: `modelShown` says what a browser may see of each. */
export function registeredModels(): { provider: string; model: string }[] {
  return available().map((p) => ({ provider: p.name, model: p.model }));
}
