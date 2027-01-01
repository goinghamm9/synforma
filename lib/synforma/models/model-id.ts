/** What a text must look like to pass for a model id. Pure; what is known about an endpoint is checked in ./server/model-id.ts. */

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

/** An id that somebody else claims: it is no address and no path either. */
export function isReportableModelId(id: string): boolean {
  return isModelId(id) && !PATH_FORMS.some((form) => form.test(id));
}
