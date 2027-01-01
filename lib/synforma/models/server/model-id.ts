/**
 * What may pass for a model id. Server only.
 *
 * Model ids are the one free text about a model that the browser gets to see: the configured ones through the status
 * endpoint, the one a server says answered through every reply and the records kept from it. Both can hold something
 * else: a value pasted into the wrong variable, or a server that names a file on its disk.
 */
import { isModelId, isReportableModelId } from "../model-id";

export { isModelId };

/**
 * The model id a server says answered, or undefined when it is not plainly an id. The id that was asked for always
 * passes: the browser knows it already.
 */
export function reportedModelId(reported: unknown, { asked, baseUrl, apiKey }: { asked: string; baseUrl: string; apiKey?: string }): string | undefined {
  if (typeof reported !== "string" || !reported) return undefined;
  if (reported === asked) return reported;
  if (!isReportableModelId(reported)) return undefined;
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
