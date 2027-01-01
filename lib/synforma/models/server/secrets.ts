/**
 * What must not pass for a model id, because the browser is told a model's id: a key, a token or an address of this server,
 * pasted into the wrong variable. Server only. The environment is read at request time and nothing of it is kept or logged.
 */
import { isModelId, isOwnHostOrKey } from "./model-id";

/** A secret shorter than this can be a placeholder ("none", "ollama"), and another provider's model can be called that. */
const REAL_SECRET = 8;
/** By the end of the variable's name, so that one added later is among them: every provider's key, the agents' token, the account. */
const SECRET_VARIABLE = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|ACCOUNT_ID|BLOBS_CONTEXT)$/;
const ADDRESS_VARIABLE = /_URL$/;
/** How the known vendors' keys begin. Such a key is refused whether or not this server has it. */
const KEY_FORM = /(?:^|[/:@"'])(?:sk-[\w-]{16}|AIza[\w-]{16}|xai-[a-z\d]{20}|gsk_[a-z\d]{8}|hf_[a-z\d]{16}|gh[pousr]_[a-z\d]{16}|github_pat_|AKIA[a-z\d]{12}|eyJ[\w-]{8,}\.)/i;

/** A value as somebody meant it: an environment file can hand the quotes over too. */
const bare = (value: string): string => value.trim().replace(/^(["'])(.*)\1$/, "$2").trim();

/** The secret inside the text, or the text a good part of the secret: a key whose end was cut off is still a key. */
function isOf(text: string, secret: string): boolean {
  const [a, b] = [text.toLowerCase(), secret.toLowerCase()];
  return b.length >= REAL_SECRET && (a.includes(b) || (a.length >= REAL_SECRET && a.length * 2 >= b.length && b.includes(a)));
}

/** Whether a text may be shown as the id of a model, wherever it was set. */
export function mayBeShown(model: string): boolean {
  const text = bare(model);
  if (!isModelId(text) || text !== model || KEY_FORM.test(text)) return false;
  return !Object.entries(process.env).some(([name, raw]) => {
    const value = bare(raw ?? "");
    if (SECRET_VARIABLE.test(name)) return isOf(text, value);
    // A one-word host is ruled out for its own endpoint only: another server can serve a model of that name.
    return ADDRESS_VARIABLE.test(name) && URL.canParse(value) && new URL(value).hostname.includes(".") && isOwnHostOrKey(text, { baseUrl: value });
  });
}
