/**
 * Which text may go to a browser as the name of a model. Server only. What stands in a variable that names a model can be
 * something else, pasted into the wrong place, so a name is shown only when it has the form of one and is no part of anything
 * else this server was configured with. The environment is read at request time and nothing of it is kept or logged.
 */

import { isModelId } from "./model-id";

/** Shorter values are placeholders ("none", "ollama") and say nothing. */
const REAL_VALUE = 8;
/**
 * Letters, digits and . - _ : / and nothing else, with an "@" only where a model id has one: in front (@cf/meta/name), or
 * once before a version that begins with a digit, or a digest (name@20240620, name@sha256:…). An address needs "://", a
 * user before its "@", or a query, and a pasted value often its quotes.
 */
const NAME_FORM = /^(?!.*:\/\/)(?=.{1,100}$)@?[A-Za-z0-9._:/-]+(?:@(?:\d[A-Za-z0-9._-]*|sha256:[a-f0-9]{8,64}))?$/;
/** The variables whose purpose is to name models or who serves them. Two of them can hold the same name. */
const NAMES_MODELS = /(?:^|_)MODEL$|^MODEL_ENDPOINTS$|^PLANNER_(?:ENSEMBLE|PROVIDER|ROUTE_\w+)$|^DECISION_PROVIDER$/;

/** By the end of the variable's name, so that one added later is among them: every provider's key, the agents' token, the account. */
const SECRET_VARIABLE = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|ACCOUNT_ID|BLOBS_CONTEXT)$/;
/** How the known vendors' keys begin. */
const KEY_FORM = /(?:^|[/:@"'])(?:sk-[\w-]{16}|AIza[\w-]{16}|xai-[a-z\d]{20}|gsk_[a-z\d]{8}|hf_[a-z\d]{16}|gh[pousr]_[a-z\d]{16}|github_pat_|AKIA[a-z\d]{12}|eyJ[\w-]{8,}\.)/i;

/** A value as somebody meant it: an environment file can hand the quotes over too. */
const bare = (value: string): string => value.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
const others = (): [name: string, value: string][] => Object.entries(process.env).flatMap(([name, raw]) => (NAMES_MODELS.test(name) || bare(raw ?? "").length < REAL_VALUE ? [] : [[name, bare(raw ?? "").toLowerCase()]]));
/** One inside the other. A name shorter than a real value is a word that can stand in any of them by chance. */
const overlaps = (name: string, value: string): boolean => name.includes(value) || (name.length >= REAL_VALUE && value.includes(name));

/** From this many characters in a row, a part of a secret is no coincidence: a key with a character missing in its middle still has it. */
const SHARED_RUN = 12;
function sharesARun(text: string, secret: string): boolean {
  for (let i = 0; i + SHARED_RUN <= text.length; i++) if (secret.includes(text.slice(i, i + SHARED_RUN))) return true;
  return false;
}

/** The name of a model as a browser may see it, or undefined when it is withheld. */
export function shownName(model: string | undefined): string | undefined {
  if (!model || !NAME_FORM.test(model) || !isModelId(model) || isSecret(model)) return undefined;
  const name = model.toLowerCase();
  return others().some(([, value]) => overlaps(name, value)) ? undefined : model;
}

/** Whether what stands where a model belongs is plainly a secret, this server's or anybody's. Such a model is not called either: its name would take the secret to a vendor. */
export function isSecret(model: string): boolean {
  const name = bare(model).toLowerCase();
  return KEY_FORM.test(bare(model)) || others().some(([variable, value]) => SECRET_VARIABLE.test(variable) && (overlaps(name, value) || sharesARun(name, value)));
}
