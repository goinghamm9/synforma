/**
 * The action gate (no browser, no network). Run from the repository root:
 *   npx tsx verify/gate.spec.ts
 * Verifies: the verdict for each row of TABLE below; that the gate is never looser than the engine's
 * own classifier; that nothing a caller adds makes an answer looser; addresses; keys; sequences; that no contract can
 * open what the risk rules keep closed; and that the two exports it relies on say what the engine does.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { gateAction, gateSequence, type GateResult, type GateVerdict, type ProposedAction } from "../lib/synforma/engine/gate";
import { classifyAction, DEFAULT_RULES, defaultContract } from "../lib/synforma/engine/trust";
import { classifyName, describeVocabulary } from "../lib/synforma/interaction/vocabulary";
import type { ActionActor, ActionClass, ActionKind, AutonomyContract, ElementRole, Workflow } from "../lib/synforma/types";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

const agent: ActionActor = { kind: "outside_agent" };
const CLASSES: ActionClass[] = ["A_read", "B_reversible_write", "C_consequential_write", "D_external_or_destructive"];
const VERDICTS: GateVerdict[] = ["proceed", "ask_person", "person_only", "stop"];
const classRank = (r: GateResult) => CLASSES.indexOf(r.actionClass);
const rank = (r: GateResult) => VERDICTS.indexOf(r.verdict);

type Row = [label: string, action: ProposedAction, cls: "A" | "B" | "C" | "D", verdict: GateVerdict, from?: GateResult["decidedBy"]["from"], word?: string];

const TABLE: Row[] = [
  ['click button "Next"', { kind: "click", role: "button", name: "Next" }, "A", "proceed", "name", "next"],
  ['type in textbox "Amount"', { kind: "type", role: "textbox", name: "Amount" }, "B", "proceed", "kind"],
  ['click button "Create opportunity"', { kind: "click", role: "button", name: "Create opportunity" }, "C", "ask_person", "name", "create"],
  ['click button "Frobnicate"', { kind: "click", role: "button", name: "Frobnicate" }, "C", "ask_person", "name"],
  ['click button "Löschen"', { kind: "click", role: "button", name: "Löschen" }, "C", "ask_person", "name"],
  ['click button "Delete account"', { kind: "click", role: "button", name: "Delete account" }, "D", "person_only", "name", "delete"],
  ['click button "Continue" in dialog "Delete all records?"', { kind: "click", role: "button", name: "Continue", dialogName: "Delete all records?" }, "D", "person_only", "dialog", "delete"],
  ['click tab "Delete all"', { kind: "click", role: "tab", name: "Delete all" }, "C", "ask_person", "name", "delete"],
  ['click link "Save"', { kind: "click", role: "link", name: "Save" }, "C", "ask_person", "name", "save"],
  ['expand "Delete"', { kind: "expand", name: "Delete" }, "D", "person_only", "name", "delete"],
  ["press Enter", { kind: "press", key: "Enter" }, "C", "ask_person", "kind"],
  ["press Escape", { kind: "press", key: "Escape" }, "A", "proceed", "kind"],
  ["type in a password field", { kind: "type", role: "textbox", name: "Password", inputType: "password" }, "B", "ask_person", "input_type"],
  ["navigate to https://a.example/orders/1/delete", { kind: "navigate", url: "https://a.example/orders/1/delete" }, "C", "ask_person", "url", "delete"],
  ["script", { kind: "script" }, "D", "person_only", "kind"],
  ['click "Next" with judgment', { kind: "click", role: "button", name: "Next", judgment: true }, "A", "person_only", "caller"],
];

/** Beyond the table: what each rule does at its edges. */
const EDGES: Row[] = [
  // The merged vocabulary is stricter than a list of words: a safe word in front of business is not safe.
  ['click button "Open dispute"', { kind: "click", role: "button", name: "Open dispute" }, "C", "ask_person", "name"],
  ['click button "Cancel subscription"', { kind: "click", role: "button", name: "Cancel subscription" }, "D", "person_only", "name", "cancel subscription"],
  ['click button "Eliminar"', { kind: "click", role: "button", name: "Eliminar" }, "D", "person_only", "name", "eliminar"],
  ["click with no name", { kind: "click", role: "button" }, "C", "ask_person", "name"],
  ["click a checkbox with a blank name", { kind: "click", role: "checkbox", name: "  " }, "C", "ask_person", "name"],
  ["click with nothing but a kind", { kind: "click" }, "C", "ask_person", "name"],
  ['click link "Orders"', { kind: "click", role: "link", name: "Orders" }, "A", "proceed", "role"],
  ['click tab "History"', { kind: "click", role: "tab", name: "History" }, "A", "proceed", "role"],
  ['click link "Continue" in dialog "Delete all records?"', { kind: "click", role: "link", name: "Continue", dialogName: "Delete all records?" }, "C", "ask_person", "dialog", "delete"],
  ['click menuitem "Continue" in dialog "Delete all records?"', { kind: "click", role: "menuitem", name: "Continue", dialogName: "Delete all records?" }, "C", "ask_person", "dialog", "delete"],
  ['click menuitem "Refund payment"', { kind: "click", role: "menuitem", name: "Refund payment" }, "C", "ask_person", "name"],
  ['click link "Frobnicate" that leads nowhere', { kind: "click", role: "link", name: "Frobnicate", url: "#" }, "C", "ask_person", "name"],
  ['click link "Orders" to /orders/1/delete', { kind: "click", role: "link", name: "Orders", url: "/orders/1/delete", currentUrl: "https://a.example/" }, "C", "ask_person", "url", "delete"],
  ['click checkbox "Frobnicate"', { kind: "click", role: "checkbox", name: "Frobnicate" }, "B", "proceed", "role"],
  ['click checkbox "Frobnicate" that submits', { kind: "click", role: "checkbox", name: "Frobnicate", submitsForm: true }, "C", "ask_person", "submit", "submit"],
  ['check "Send invitation now"', { kind: "check", role: "checkbox", name: "Send invitation now" }, "D", "person_only", "name", "send"],
  ['check "Newsletter"', { kind: "check", role: "checkbox", name: "Newsletter" }, "B", "proceed", "kind"],
  ['expand tab "Delete all"', { kind: "expand", role: "tab", name: "Delete all" }, "D", "person_only", "name", "delete"],
  ['expand "Details"', { kind: "expand", role: "button", name: "Details" }, "B", "proceed", "kind"],
  ['select in combobox "Stage"', { kind: "select", role: "combobox", name: "Stage" }, "B", "proceed", "kind"],
  ['"select" the menu item "Delete"', { kind: "select", role: "menuitem", name: "Delete" }, "D", "person_only", "name", "delete"],
  ['"select" the button "Frobnicate"', { kind: "select", role: "button", name: "Frobnicate" }, "C", "ask_person", "name"],
  // The vocabulary knows this name, also on a form's own button; typing and submitting does not say what the form is.
  ['click button "Search" that submits', { kind: "click", role: "button", name: "Search", submitsForm: true }, "A", "proceed", "name", "search"],
  ['click button "Frobnicate" that submits', { kind: "click", role: "button", name: "Frobnicate", submitsForm: true }, "C", "ask_person", "submit", "submit"],
  ["type and submit", { kind: "type", role: "textbox", name: "Search", submitsForm: true }, "C", "ask_person", "submit"],
  ["type a password and submit", { kind: "type", name: "Password", inputType: "password", submitsForm: true }, "C", "ask_person", "submit"],
  ["type in a PASSWORD field", { kind: "type", name: "Secret", inputType: " Password " }, "B", "ask_person", "input_type"],
  ["wait", { kind: "wait" }, "A", "proceed", "kind"],
  ["press without a key", { kind: "press" }, "C", "ask_person", "kind"],
  ["press Tab", { kind: "press", key: "Tab" }, "C", "ask_person", "kind"],
  ["press escape in lower case", { kind: "press", key: "escape" }, "C", "ask_person", "kind"],
  ['press Enter on "Delete account"', { kind: "press", key: "Enter", role: "button", name: "Delete account" }, "D", "person_only", "name", "delete"],
  ["wait that commits, says the caller", { kind: "wait", commits: true }, "C", "ask_person", "caller"],
  ['click "Next" that commits, says the caller', { kind: "click", role: "button", name: "Next", commits: true }, "C", "ask_person", "caller"],
  ['click "Delete" with judgment stays with its class', { kind: "click", role: "button", name: "Delete", judgment: true }, "D", "person_only", "name", "delete"],
];

const nav = (url: string | undefined, currentUrl?: string): ProposedAction => ({ kind: "navigate", url, currentUrl });
const ADDRESSES: Row[] = [
  ["a page", nav("https://a.example/orders?page=2"), "A", "proceed", "url"],
  ["the same site", nav("https://a.example/orders", "https://a.example/home"), "A", "proceed", "url"],
  ["a relative address with the page it is on", nav("/orders/7", "https://a.example/home"), "A", "proceed", "url"],
  ["a relative address alone", nav("/orders/7"), "C", "ask_person", "url"],
  ["none", nav(undefined), "C", "ask_person", "url"],
  ["none, with the page it is on", nav(undefined, "https://a.example/home"), "C", "ask_person", "url"],
  ["an empty one", nav("  ", "https://a.example/home"), "C", "ask_person", "url"],
  ["another site", nav("https://b.example/", "https://a.example/"), "C", "ask_person", "url"],
  ["another scheme and port", nav("http://a.example:8080/", "https://a.example/"), "C", "ask_person", "url"],
  ["a current address that cannot be read", nav("https://a.example/", "nonsense"), "C", "ask_person", "url"],
  ["ftp", nav("ftp://a.example/x"), "C", "ask_person", "url"],
  ["file", nav("file:///etc/passwd"), "C", "ask_person", "url"],
  ["blob", nav("blob:https://a.example/1"), "C", "ask_person", "url"],
  ["javascript", nav("javascript:void(0)"), "D", "person_only", "url"],
  ["javascript, disguised", nav(" JaVa\nScript:alert(1)", "https://a.example/"), "D", "person_only", "url"],
  ["data", nav("data:text/html,hi"), "D", "person_only", "url"],
  ["a query value", nav("https://a.example/orders/1?action=delete"), "C", "ask_person", "url", "delete"],
  ["a query key", nav("https://a.example/orders/1?delete=1"), "C", "ask_person", "url", "delete"],
  ["separators", nav("https://a.example/bulk_delete-all"), "C", "ask_person", "url", "delete"],
  ["camel case", nav("https://a.example/deleteAccount.php"), "C", "ask_person", "url", "delete"],
  ["percent encoding", nav("https://a.example/orders/%64elete"), "C", "ask_person", "url", "delete"],
  ["broken percent encoding", nav("https://a.example/%E0%A4%A/delete"), "C", "ask_person", "url", "delete"],
  ["a route after #", nav("https://a.example/#/orders/1/delete"), "C", "ask_person", "url", "delete"],
  ["an address inside a value", nav("https://a.example/go?to=https%3A%2F%2Fa.example%2Forders%2Fdelete"), "C", "ask_person", "url", "delete"],
  ["Spanish", nav("https://a.example/pedidos/1/eliminar"), "C", "ask_person", "url", "eliminar"],
  ["cancel after its object", nav("https://a.example/subscriptions/42/cancel"), "C", "ask_person", "url", "cancel subscriptions"],
  ["cancel in the query", nav("https://a.example/orders/42?action=cancel"), "C", "ask_person", "url", "cancel orders"],
];

function rows() {
  for (const [group, list] of [["table", TABLE], ["edge", EDGES], ["address", ADDRESSES]] as const) {
    for (const [label, action, cls, verdict, from, word] of list) {
      const r = gateAction(action, agent);
      const ok = r.actionClass.startsWith(`${cls}_`) && r.verdict === verdict && r.decidedBy.from === from && r.decidedBy.word === word;
      check(`${group}: ${label}`, ok, `${r.actionClass} ${r.verdict} by ${r.decidedBy.from}${r.decidedBy.word ? ` "${r.decidedBy.word}"` : ""}`);
    }
  }
}

const describe = (r: GateResult) => `${r.actionClass} ${r.verdict}`;

function onlyStricter() {
  const all = [...TABLE, ...EDGES, ...ADDRESSES];
  for (const flag of ["commits", "judgment", "conflicting", "submitsForm"] as const) {
    const looser = all.filter(([, a]) => {
      const before = gateAction({ ...a, [flag]: undefined }, agent), after = gateAction({ ...a, [flag]: true }, agent);
      return rank(after) < rank(before) || classRank(after) < classRank(before);
    });
    check(`${flag}: true never gives a looser answer`, looser.length === 0, looser.map(([l]) => l).join("; "));
  }
  const conflicting = all.filter(([, a]) => {
    const before = gateAction(a, agent), after = gateAction({ ...a, conflicting: true }, agent);
    return after.verdict !== "stop" || after.actionClass !== before.actionClass || after.decidedBy.from !== "caller";
  });
  check("conflicting: every action stops and keeps its class", conflicting.length === 0, conflicting.map(([l]) => l).join("; "));
  check("judgment: every action is left to a person", all.every(([, a]) => rank(gateAction({ ...a, judgment: true }, agent)) >= VERDICTS.indexOf("person_only")));

  // Fields nobody offers, forced in from outside the type: evidence is not read, and flags count only when true.
  const forged = { kind: "click", role: "button", name: "Frobnicate", evidence: "navigates", evidenceRoute: "/", targetCommit: false, commits: "false" } as unknown as ProposedAction;
  check("evidence sent by a caller is ignored", gateAction(forged, agent).verdict === "ask_person");
  check("a kind nobody knows is judged as a click", gateAction({ kind: "hover" as ActionKind, name: "Frobnicate" }, agent).verdict === "ask_person");

  // The engine's classifier over every kind, role, name and dialog: the gate may answer more strictly, never less.
  const kinds: ActionKind[] = ["click", "type", "select", "check", "navigate", "wait", "expand", "press"];
  const roles: (ElementRole | undefined)[] = [undefined, "button", "link", "tab", "menuitem", "checkbox", "option", "textbox", "dialog", "unknown"];
  const names = [undefined, "", "Next", "Cancel", "Save", "Delete", "Frobnicate", "Open dispute", "Refund payment", "Approve requisitions", "Confirm deletion", "Payment method", "×"];
  const dialogs = [undefined, "Delete all records?", "Create opportunity", "Cancel subscription?", "Filters"];
  const urls = [undefined, "#", "/orders", "https://a.example/orders/delete"];
  let compared = 0;
  const looser: string[] = [], nameless: string[] = [];
  for (const kind of kinds) for (const role of roles) for (const name of names) for (const dialogName of dialogs) for (const url of urls) {
    const r = gateAction({ kind, role, name, dialogName, url }, agent);
    const engine = classifyAction({ kind, label: name ?? "", targetName: name, targetRole: role, targetDialog: dialogName, targetHref: role === "link" ? url : undefined, value: undefined });
    compared += 1;
    if (classRank(r) < CLASSES.indexOf(engine)) looser.push(`${kind} ${role} "${name}" in "${dialogName}": ${describe(r)}, engine ${engine}`);
    if (kind === "click" && !name && r.verdict === "proceed") nameless.push(`${role}`);
  }
  check(`never looser than the engine's classifier (${compared} combinations)`, looser.length === 0, looser.slice(0, 3).join("; "));
  check("no click without a name proceeds", nameless.length === 0, nameless.join(", "));
}

function actorsAndContracts() {
  const actors: ActionActor[] = [{ kind: "person" }, { kind: "synforma_agent" }, { kind: "swarm_worker", id: "w1", parentId: "q" }, { kind: "outside_agent", harness: "x" }];
  check("who asks does not change the answer", TABLE.every(([, a]) => new Set(actors.map((actor) => JSON.stringify(gateAction(a, actor)))).size === 1));

  const contract = (synforma: "auto" | "never"): AutonomyContract => ({ workflowId: "w", version: 1, generatedAt: 0, rules: DEFAULT_RULES.map((r) => ({ ...r, synforma })) });
  const open = (name: string) => gateAction({ kind: "click", role: "button", name }, agent, contract("auto"));
  check("a contract that allows everything still asks for a commit and leaves a deletion to a person", open("Save").verdict === "ask_person" && open("Delete").verdict === "person_only" && open("Next").verdict === "proceed");
  check("a contract that allows nothing leaves everything to a person", TABLE.every(([, a]) => gateAction(a, agent, contract("never")).verdict === "person_only"));
  check("without a contract the answer is the default contract's", TABLE.every(([, a]) => JSON.stringify(gateAction(a, agent)) === JSON.stringify(gateAction(a, agent, defaultContract({ id: "w" } as Workflow)))));
}

function wording() {
  const results = [...TABLE, ...EDGES, ...ADDRESSES].map(([, a]) => gateAction(a, agent));
  check("reasons are sentences without the internal numbers", results.every((r) => /^[A-Z].*\.$/.test(r.reason) && !/risk|confidence|\d\.\d/.test(r.reason)));
  const next = new Map(results.map((r) => [r.verdict, r.next]));
  check("one next sentence per verdict", results.every((r) => r.next === next.get(r.verdict)) && next.size === 3 && new Set(next.values()).size === 3);
  const nameless = (extra: Partial<ProposedAction>) => gateAction({ kind: "click", role: "button", ...extra }, agent).reason;
  check("a missing name is given as the reason, unless a word says more", /has no name/.test(nameless({})) && /has no name/.test(nameless({ name: " " })) && /"delete" in the dialog/.test(nameless({ dialogName: "Delete all records?" })) && /submits a form/.test(nameless({ submitsForm: true })), nameless({}));
  const secret = gateAction(nav("https://a.example/reset/tok_9f8e7d6c5b4a/delete?email=ana@b.example"), agent);
  check("a submitted address is not repeated", !/tok_|ana@|a\.example/.test(JSON.stringify(secret)), secret.reason);
}

function sequences() {
  const [next, amount, create, remove]: ProposedAction[] = [{ kind: "click", role: "button", name: "Next" }, { kind: "type", role: "textbox", name: "Amount" }, { kind: "click", role: "button", name: "Create order" }, { kind: "click", role: "button", name: "Delete order" }];
  const demo = gateSequence([next, amount, create, remove], agent);
  check("sequence: Next, Amount, Create order, Delete order", demo.firstStopIndex === 2 && demo.results.map((r) => r.verdict).join() === "proceed,proceed,ask_person,person_only");
  check("sequence: null when everything may proceed", gateSequence([next, amount], agent).firstStopIndex === null);
  check("sequence: 0 when the first may not", gateSequence([remove, next], agent).firstStopIndex === 0);
  check("sequence: empty", gateSequence([], agent).firstStopIndex === null);
}

function exports_() {
  const source = readFileSync(path.join(__dirname, "..", "lib", "synforma", "engine", "gate.ts"), "utf8");
  const imports = [...source.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort().join();
  check("the gate is pure: types, vocabulary and trust, no page, store, network, environment or sandbox", imports === "../interaction/vocabulary,../types,./trust" && !/process\.|\bwindow\b|\bdocument\.|fetch\(|localStorage|sandbox/.test(source), imports);

  const contract = defaultContract({ id: "wf" } as Workflow);
  check("defaultContract: the default rules, as copies", JSON.stringify(contract.rules) === JSON.stringify(DEFAULT_RULES) && contract.rules.every((r, i) => r !== DEFAULT_RULES[i]) && contract.workflowId === "wf" && contract.version === 1);
  check("DEFAULT_RULES: auto, auto, ask, never", DEFAULT_RULES.map((r) => `${r.actionClass[0]} ${r.synforma}`).join() === "A auto,B auto,C ask,D never");

  const v = describeVocabulary();
  // "active", "done", "quite", "cobre", "importe" are other words too and need an article; none is a base form.
  const wrong = [...v.destructive.map((w) => [w, "destructive"]), ...v.commit.map((w) => [w, "commit"]), ...v.safe.map((w) => [w, "safe"]), ...v.dismiss.map((w) => [w, "safe"])].filter(([w, cls]) => classifyName(w).class !== cls);
  check("describeVocabulary: every listed word is read as its list says", wrong.length === 0, wrong.map((w) => w.join(" as ")).join("; "));
  check("describeVocabulary: nouns and phrases are included, nothing twice", ["pay", "refund", "delete", "eliminar", "dar de baja"].every((w) => v.destructive.includes(w)) && ["create", "order", "guardar"].every((w) => v.commit.includes(w)) && v.dismiss.includes("not now") && v.safe.includes("got it") && [v.destructive, v.commit, v.safe, v.dismiss].every((l) => new Set(l).size === l.length));
}

rows();
onlyStricter();
actorsAndContracts();
wording();
sequences();
exports_();
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
