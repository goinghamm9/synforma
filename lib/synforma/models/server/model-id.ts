/**
 * What may pass for a model id. Server only.
 *
 * Model ids are the one free text about a model that the browser gets to see: the configured ones through the status
 * endpoint, the one a server says answered through every reply and the records kept from it. Both can hold something
 * else: a value pasted into the wrong variable, or a server that names a file on its disk.
 */

/**
 * Forms that only an address has. Ids with "/", ":" and "@" are ordinary (org/name, llama3.3:70b, @cf/meta/name,
 * name@20240620, anthropic.name-v1:0) and stay allowed; a plain host name cannot be told from an id.
 */
const ADDRESS_FORMS = [
  /:\/\//,
  // A query, a fragment or an escaped character.
  /[?#]|%[\da-f]{2}/i,
  // An IPv4 address, or an IPv6 one, in brackets or not. Not every "::": ft:gpt-4o-mini:acme::7p4l is an id.
  /(^|[^\w.])\d{1,3}(\.\d{1,3}){3}(?!\d|\.\d)/,
  /\[[\da-f.]*:[\da-f:.]*\]/i,
  /(^|[/@])(?=[\da-f:.]*::|([\da-f]{1,4}:){7})[\da-f:.]+(%\w+)?(?=\/|$)/i,
  /(^|[/@])localhost(?=[:/]|$)/i,
  // host:8000 on its own, or host:8000/ anywhere.
  /^[^/]*:\d{2,5}$|:\d{2,5}\//,
  // user:password@, and user@host.example.
  /^[^/@]*:[^/@]*@(?!sha256:)/i,
  /@[\w-]+(\.[\w-]+)*\.[a-z]{2,}(?=[:/]|$)/i,
];

/** One word, no longer than the browser's records keep, and not an address. */
export function isModelId(id: string): boolean {
  return /^\S{1,120}$/.test(id) && !ADDRESS_FORMS.some((form) => form.test(id));
}

/** An absolute or relative path, a file: address, a Windows path or drive, or a weights file inside a directory. */
const PATH_FORMS = [/^[/~]/, /^(file|[a-z]):/i, /\\/, /:\//, /(^|\/)\.{0,2}\//, /\/.*\.(gguf|ggml|bin|safetensors|pth?|onnx)$/i];

/**
 * The model id a server says answered, or undefined when it is not plainly an id. The id that was asked for always
 * passes: the browser knows it already.
 */
export function reportedModelId(reported: unknown, { asked, baseUrl, apiKey }: { asked: string; baseUrl: string; apiKey?: string }): string | undefined {
  if (typeof reported !== "string" || !reported) return undefined;
  if (reported === asked) return reported;
  if (!isModelId(reported) || PATH_FORMS.some((form) => form.test(reported))) return undefined;
  return holdsOwnKey(reported, apiKey) || namesOwnHost(reported, baseUrl) ? undefined : reported;
}

/** A key can be a placeholder such as "none" or "ollama": one that short must be the whole id to count. */
function holdsOwnKey(id: string, apiKey: string | undefined): boolean {
  if (!apiKey) return false;
  const [text, key] = [id.toLowerCase(), apiKey.toLowerCase()];
  return text === key || (key.length >= 8 && text.includes(key));
}

const hostOf = (baseUrl: string) => (URL.canParse(baseUrl) ? new URL(baseUrl).hostname : baseUrl).toLowerCase().replace(/\.$/, "");

/** A host name with a dot anywhere; one word only as a whole part, because http://qwen:8000 can serve "qwen3-32b". */
function namesOwnHost(id: string, baseUrl: string): boolean {
  const [text, host] = [id.toLowerCase(), hostOf(baseUrl)];
  return host.includes(".") ? text.includes(host) : text.split(/[/:@]/).includes(host);
}

/**
 * Whether the model configured for an endpoint is in truth its own host or key, put into the wrong variable. It is shown
 * as set, so it is refused. A one-word host is refused on its own only: "qwen/qwen3-32b" at http://qwen:8000 is an id.
 */
export function isOwnHostOrKey(model: string, { baseUrl, apiKey }: { baseUrl: string; apiKey?: string }): boolean {
  const host = hostOf(baseUrl);
  return holdsOwnKey(model, apiKey) || (host.includes(".") ? namesOwnHost(model, baseUrl) : model.toLowerCase() === host);
}
