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
  // An IPv4 address, or an IPv6 one in brackets.
  /(^|[^\w.])\d{1,3}(\.\d{1,3}){3}(?!\d|\.\d)/,
  /\[[\da-f.]*:[\da-f:.]*\]/i,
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

/** An absolute or relative path, a Windows path, or a weights file inside a directory. */
const PATH_FORMS = [/^[/~]/, /\\/, /:\//, /(^|\/)\.{0,2}\//, /\/.*\.(gguf|ggml|bin|safetensors|pth?|onnx)$/i];

/**
 * The model id a server says answered, or undefined when it is not plainly an id. The id that was asked for always
 * passes: the browser knows it already.
 */
export function reportedModelId(reported: unknown, { asked, baseUrl, apiKey }: { asked: string; baseUrl: string; apiKey?: string }): string | undefined {
  if (typeof reported !== "string" || !reported) return undefined;
  if (reported === asked) return reported;
  if (!isModelId(reported) || PATH_FORMS.some((form) => form.test(reported))) return undefined;
  const text = reported.toLowerCase();
  const own = [URL.canParse(baseUrl) ? new URL(baseUrl).hostname : baseUrl, apiKey ?? ""];
  return own.some((part) => part && text.includes(part.toLowerCase())) ? undefined : reported;
}
