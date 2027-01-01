import { actsOnMany, alsoNamesAList, classifyPlaceName, endingAmong, endsWhateverFollows, isOnlyAVerb, isProofOfNoun, joinedVerb, onlyTells, type NameClass } from "./vocabulary";
import { unjoined, visible } from "./text";

/**
 * Address reader: what opening an address would do, by its own words.
 *
 * Opening an address counts as a read, as the protocol defines GET, unless the address holds an instruction: "/orders/42/
 * cancel", "?action=approve", "/logout". Read one path segment, query key or query value at a time, unescaped until nothing
 * changes, the route after "#" included. Pure: no DOM, no network.
 *
 * Limits: English and Spanish only ("/supprimer/42" reads like a page), an encoded value is not decoded ("?q=ZGVsZXRl"),
 * a word in a host or a user name is not read, and no more than MAX_WORDS words are: what an address holds after them is
 * unknown.
 */

/** Each word is read with the ones after it, and a caller can send an address of any length. */
const MAX_WORDS = 60;

export interface AddressVerdict {
  /** `safe`: opening it reads a page. `unknown`: it cannot be read, or is no web page. */
  class: NameClass;
  /** The word that decided. */
  word?: string;
  why: string;
}

// ── Taking an address apart ──

const noSpace = (url: string) => url.replace(/[\u0000-\u0020]+/g, "");
/** The usual way to write a link that leads nowhere. */
const INERT_SCRIPT = /^javascript:(void\(?0\)?)?;?$/i;
export const isScript = (url: string) => /^javascript:/i.test(noSpace(url));
export const isInert = (url: string) => INERT_SCRIPT.test(noSpace(url));

export function parseAddress(url: string | undefined, base?: string): URL | undefined {
  try {
    return new URL(url ?? "", base);
  } catch {
    return undefined;
  }
}

/** Percent escapes undone; where they are not valid UTF-8, the plain letters among them still are. */
function unescapeOnce(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

/** Escaped as often as it was escaped; undefined when there is no end to it. */
export function unescapeAll(s: string): string | undefined {
  for (let i = 0; i < 6; i++) {
    const next = unescapeOnce(s);
    if (next === s) return s;
    s = next;
  }
  return undefined;
}

/** The words of an address, one path segment, query key or query value at a time. */
export function piecesOf(text: string): string[][] {
  return text.split(/[/;=&?#:,|\\]+/).map((p) => unjoined(visible(p)).normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().match(/\p{L}+/gu) ?? []).filter((p) => p.length);
}

// ── Words that do something when the page opens ──

const set = (words: string) => new Set(words.trim().split(/\s+/));
/** An address has no spaces, so verbs run into the next word: "/deleteuser", "/bulkdelete". Only verbs that are nothing else. */
const JOINED = /delete|remove|destroy|purge|erase|unsubscribe|deactivate|revoke|uninstall|eliminar|borrar/;
/** Abbreviations that stand alone; "del" inside a Spanish phrase is an article. */
const SHORT = set(`del rm`);
/** Opening one of these can already do it. "create", "register", "order" or "checkout" usually open a form. */
const COMMITS = set(`
  confirm accept submit resubmit save activate enable restore merge assign logout logoff signout
  clear apply grant finish finalize finalise complete generate authorize authorise
  confirmar aceptar guardar activar restaurar limpiar aplicar autorizar finalizar completar terminar generar asignar habilitar
`);
const LEAVING = /^(log|sign) (out|off)$/;
/** Query keys that commit by being there, whatever their value: "?commit=1", "?confirmed=true". */
const COMMITTING_KEYS = set(`commit commits confirmed confirmado`);
/** Query keys whose value is an instruction rather than something to look for. */
const INSTRUCTING_KEYS = set(`action act do op operation cmd command method task event step btn button verb func function fn perform accion operacion`);
/** "?end=2026-01-31" is a date; "?end=1" ends something. */
const SWITCHED_ON = /^(|1|true|yes|on|si)$/i;
/** What an application does to one record without a word from the vocabulary: "/users/7/block", "?action=restart". */
const DONE_TO_RECORD = set(`
  unpublish block unblock lock unlock mute restart reboot start pause resume run execute process trigger launch release ship
  upgrade downgrade renew subscribe follow unfollow deny decline escalate reopen retry sync mark unlink unassign leave kick clone duplicate convert
  bloquear desbloquear pausar reiniciar iniciar ejecutar procesar renovar rechazar marcar
`);

type Found = { word: string; class: "destructive" | "commit" } | undefined;
const destructive = (word: string | undefined): Found => (word ? { word, class: "destructive" } : undefined);
const commit = (word: string | undefined): Found => (word ? { word, class: "commit" } : undefined);
/** A verb that runs into another word can be of either class: "deleteuser", "submitorder". */
const byWord = (word: string | undefined): Found => (word && COMMITS.has(word) ? commit(word) : destructive(word));

/** The word that decided, without what stands next to it in the address: in "cancel ana" the verb alone; "cancel order" stays. */
const ownWord = (word: string | undefined) => (word?.includes(" ") && classifyPlaceName(word).class !== "destructive" ? word.split(" ")[0] : word);

function destructivePiece(piece: string[]): Found {
  if (piece.length === 1 && SHORT.has(piece[0])) return destructive(piece[0]);
  const last = piece[piece.length - 1];
  for (let i = 0; i < piece.length; i++) {
    // Read from each word on, because "/order-pay" has its verb last. The end counts too: "/pay-report" is a report.
    const from = [...piece.slice(i, i + 4), ...(i + 4 < piece.length ? [last] : [])].join(" ");
    const verdict = classifyPlaceName(from);
    // "/archive" and "/refunds/transfer" can be the list as well as the instruction.
    if (verdict.class === "destructive") return piece.length === 1 && alsoNamesAList(piece[0]) ? commit(piece[0]) : destructive(ownWord(verdict.word));
    const joined = JOINED.exec(piece[i])?.[0] ?? joinedVerb(piece[i], COMMITS);
    if (joined) return byWord(joined);
    const many = actsOnMany(piece.slice(i));
    if (many) return commit(many);
  }
  return undefined;
}

/** "/requests/7/cancel", "/stop/9", "/bulk-close": nothing is dismissed by opening an address, so it ends something. */
function endingPiece(piece: string[], isKey = false): Found {
  if (piece.length > 1 && isProofOfNoun(piece[piece.length - 1])) return undefined;
  const alone = !isKey && !(piece[0] === "end" && /^(date|dates|time|day|user|users)$/.test(piece[1] ?? ""));
  return destructive(piece.find((w, i) => endsWhateverFollows(w, i === 0 && alone)));
}

const committingWord = (piece: string[]) => commit(piece.flatMap((w, i) => [w, `${w} ${piece[i + 1] ?? ""}`]).find((w) => COMMITS.has(w) || LEAVING.test(w)));
const doneToRecord = (piece: string[]) => commit(DONE_TO_RECORD.has(piece[0]) ? piece[0] : undefined);

/** Any instruction of the vocabulary, for a place in an address where only an instruction can stand. */
function instructionIn(piece: string[]): Found {
  const noun = piece.length > 1 && isProofOfNoun(piece[piece.length - 1]); // "/orders/42/order-history"
  const all = [classifyPlaceName(piece.join(" ")), ...(noun ? [] : piece.map((w) => classifyPlaceName(w)))];
  return commit(all.find((v) => v.class === "commit")?.word) ?? endingPiece(piece) ?? doneToRecord(piece) ?? commit(piece.length === 1 && /^(put|patch)$/.test(piece[0]) ? piece[0] : undefined);
}
/** There "archive" and "pay" are no lists either. */
const verbIn = (piece: string[]): Found => destructive(piece.length === 1 && alsoNamesAList(piece[0]) ? piece[0] : undefined);

interface Address {
  path: string[][];
  /** The last path segment, when a segment before it names a record ("/orders/42/complete"). */
  onRecord: string[][];
  query: { key: string[][]; value: string[][]; switchedOn: boolean }[];
}

/** The last segment of a path, behind one with a number in it. A version ("/v1/") is not a record. */
function afterRecord(path: string): string {
  const segments = path.split(/[/;?]+/).filter(Boolean);
  const last = segments.pop() ?? "";
  return !/\d/.test(last) && segments.some((p) => /\d/.test(p) && !/^v\d+$/i.test(p)) ? last : "";
}

/** The worst of several findings, the first of them when they are equal: "/archive/42/delete" deletes, whatever stands before it. */
const worst = (found: Found[]): Found => found.find((f) => f?.class === "destructive") ?? found.find(Boolean);

/** The word in an address that says it does more than show a page. */
function actingWord({ path, onRecord, query }: Address): Found {
  const keys = query.flatMap((q) => q.key);
  const switched = query.filter((q) => q.switchedOn).flatMap((q) => q.key);
  const instructions = query.filter((q) => q.key.flat().some((w) => INSTRUCTING_KEYS.has(w))).flatMap((q) => q.value);
  const pieces = [...path, ...query.flatMap((q) => [...q.key, ...q.value])];
  return worst([
    ...[...onRecord, ...instructions].map(verbIn),
    ...pieces.map(destructivePiece),
    // "/subscriptions/42/cancel", "/cancel/order/42" and "/orders/42?action=cancel" all cancel something.
    destructive(endingAmong(pieces.flat())),
    ...path.map((p) => endingPiece(p)),
    ...keys.map((p) => endingPiece(p, true)),
    ...switched.map((p) => endingPiece(p) ?? doneToRecord(p)),
    ...[...path, ...keys].map(committingWord),
    commit(keys.flat().find((w) => COMMITTING_KEYS.has(w))),
    ...[...onRecord, ...instructions].map(instructionIn),
  ]);
}

const RECORD = /(?<![^/=&?#;,])([A-Z]{1,6})(?:-\d+)+(?![^/=&?#;,])/g;
/** Somewhere for a relative address to start from. Its own words are not read. */
const SOMEWHERE = "http://localhost/";

/** What a link adds to the address of the page it is on. A link that stays there says nothing with the words that were there already. */
function addedTo(url: URL, page: URL | undefined): { path: string; pairs: [string, string][]; hash: string } {
  const all = { path: url.pathname, pairs: [...url.searchParams] as [string, string][], hash: url.hash };
  if (!page || url.origin !== page.origin || url.pathname !== page.pathname || url.href === page.href) return all;
  const had = new Set([...page.searchParams].map((p) => p.join("=")));
  return { path: "", pairs: all.pairs.filter((p) => !had.has(p.join("="))), hash: url.hash === page.hash ? "" : url.hash };
}

/**
 * What opening an address does. Without `base`, a relative one is read on its own. `link`: the address of a link on a page
 * somebody sees. There, as in the link's name, a form that only tells is a place ("/mail/sent", "/invoices/paid"), and an
 * identifier is a record ("/payments/PAY-3020"). `stays`: the base is the page the link is on, so that "#details" or
 * "?page=2" is read as what it adds to it.
 */
export function readAddress(address: string, { base = SOMEWHERE, link = false, stays = false }: { base?: string; link?: boolean; stays?: boolean } = {}): AddressVerdict {
  const url = parseAddress(address, base);
  if (!url) return { class: "unknown", why: "the address cannot be read" };
  if (url.protocol === "javascript:" || url.protocol === "data:") return { class: "destructive", why: "the address carries code or content of its own instead of naming a page" };
  if (url.protocol !== "http:" && url.protocol !== "https:") return { class: "unknown", why: "the address is not a web page" };
  const own = addedTo(url, stays ? parseAddress(base) : undefined);
  // A single-page application keeps its route after "#", and a value can hold an address of its own.
  const [route, ...routeQuery] = own.hash.split(/[?&]/);
  const pairs = [...own.pairs, ...new URLSearchParams(routeQuery.join("&"))];
  const texts = [own.path, route, ...pairs.flat()].map(unescapeAll);
  if (texts.some((t) => t === undefined)) return { class: "unknown", why: "the address cannot be read" };
  let left = MAX_WORDS, cut = false;
  const pieces = (text: string, isKey = false) => {
    const all = piecesOf(link ? text.replace(RECORD, (id, letters: string) => (isOnlyAVerb(letters.toLowerCase()) ? id : "")) : text).map((p) => (link ? p.filter((w) => !onlyTells(w) || (isKey && COMMITTING_KEYS.has(w))) : p)).filter((p) => p.length);
    return all.flatMap((p) => {
      if (p.length > left) cut = true;
      const read = p.slice(0, left);
      left -= read.length;
      return read.length ? [read] : [];
    });
  };
  const [path, hash, ...rest] = texts.map((t, i) => pieces(t!, i >= 2 && i % 2 === 0));
  const last = (text: string) => { left += 4; return pieces(text); };
  const acts = actingWord({
    path: [...path, ...hash],
    onRecord: [...last(afterRecord(texts[0]!)), ...last(afterRecord(texts[1]!))],
    query: pairs.map(([, value], i) => ({ key: rest[2 * i], value: rest[2 * i + 1], switchedOn: SWITCHED_ON.test(value.trim()) })),
  });
  if (acts && (acts.class === "destructive" || !cut)) return { ...acts, why: `the address says "${acts.word}"` };
  return cut ? { class: "unknown", why: "the address is too long to be read" } : { class: "safe", why: "opening a page reads it" };
}
