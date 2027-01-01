import type { Action, ActionResult, ActivationEvidence, PageModel, SemanticElement, WorkGraph } from "../types";
import type { ClickCheck, IframeDriver } from "../interaction/driver";
import { COMMIT_PROBABILITY, type Decider } from "../decisions/types";
import { generalizeRoute, pageStateLabel } from "../interaction/snapshot";
import { slug } from "../interaction/text";
import { explainVerdict, hasDestination, isFormStep, openToEvidence, readControl } from "../interaction/vocabulary";
import { AT_ONCE, classifyEntry, holdsValue } from "./trust";
import { annotateNode, nodeId, upsertEdge, upsertNode } from "../graph/work-graph";

/**
 * Autonomous discovery.
 *
 * Given nothing but a start URL, the explorer crawls the application through
 * generic semantics: links, menus, tabs, disclosures, multi-step forms and
 * dialogs. It never executes a control whose name, dialog or submit type says it
 * commits (create, submit, delete…), whatever its role: discovery never commits.
 * Such a control is recorded with the reason it was not tried (`notTried`).
 *
 * What was read of a control belongs to that control. Every click and every entry is checked on the live target in the
 * moment before it is made: the same control, read again, or nothing (`act`). Discovery never takes another one for it.
 * A dialog is left without answering it, with Escape or by loading the page again.
 *
 * A menu item whose name says nothing is tried, after the decision model (when
 * there is one) has had its say: most workflows start behind such an item.
 */

/** An action and the control it was read for. */
interface Step { action: Action; on: SemanticElement }

export interface DiscoveredState {
  id: string;
  label: string;
  route: string;
  url: string;
  page: PageModel;
  /** Replayable actions from the application root to this state. */
  path: Action[];
  depth: number;
  parentId?: string;
  via?: Action;
  /** Elements that had to be expanded to reveal fields on this state (name → field keys). */
  revealed: Record<string, string[]>;
  screenNodeId: string;
}

export type ExploreEvent =
  | { type: "log"; message: string; level?: "info" | "warn" }
  | { type: "state"; state: DiscoveredState }
  | { type: "action"; action: Action; result: ActionResult }
  | { type: "graph"; graph: WorkGraph }
  | { type: "done"; stats: ExploreStats };

export interface ExploreStats {
  screens: number;
  actions: number;
  fields: number;
  objects: number;
  statesVisited: number;
  durationMs: number;
  stoppedBy: "exhausted" | "state-limit" | "time-limit" | "aborted";
  /** Menu items put to the decision model (would activating this commit data?), and how many it marked as commits. */
  decisions: { asked: number; commits: number };
}

export interface ExploreOptions {
  driver: IframeDriver;
  startUrl: string;
  appName: string;
  graph: WorkGraph;
  limits?: { maxStates?: number; maxDepth?: number; timeBudgetMs?: number; maxInstancesPerRoute?: number };
  onEvent?: (e: ExploreEvent) => void;
  signal?: AbortSignal;
  /** A decision model that confirms which menu items would commit data before any is tried; omitted → the vocabulary alone. */
  decider?: Decider;
}

/** Proposes a forward step for the log; `isFormStep` decides. */
const NEXT_RE = /^(next|continue|proceed)\b/i;

/** A link discovery may follow: into the application, and the reader says that it only opens a page. */
const isFollowed = (a: SemanticElement) => a.role === "link" && Boolean(a.href) && !a.commit && readControl(a).class === "safe";

/** Why a button that says it opens a menu or a section is not opened; undefined when it may be. */
function notOpenedReason(a: SemanticElement): string | undefined {
  const read = readControl(a);
  if (a.commit) return a.commitReason?.why ?? "a commit";
  if (a.pressed !== undefined) return AT_ONCE;
  return read.class === "safe" || openToEvidence(read) ? undefined : explainVerdict(read);
}

/** Why discovery left a control alone, for its Work Graph node; undefined when it may be tried. */
export function notTriedReason(a: SemanticElement): string | undefined {
  if (a.commit) return a.commitReason?.why ?? "a commit";
  if (a.role === "tab") return undefined;
  if (a.dialogName) return "discovery leaves a dialog without answering it";
  const read = readControl(a);
  if (a.role === "menuitem") {
    // An item that is ticked or not sets a value the moment it is clicked.
    if (holdsValue(a)) return classifyEntry(a).why;
    return read.class === "safe" || openToEvidence(read) ? undefined : explainVerdict(read);
  }
  if (a.role !== "link") return a.popup || a.expanded !== undefined ? notOpenedReason(a) : undefined;
  if (!hasDestination(a.href)) return "a link that leads nowhere is a button of unknown effect";
  return read.class === "safe" ? undefined : explainVerdict(read);
}

/**
 * Why discovery does not flip a switch or a checkbox; undefined when it may. In a form a toggle is a draft until the form
 * is sent, unless its own words commit to something; outside one it takes effect at once, whatever it is called.
 */
export function toggleNotTriedReason(t: SemanticElement): string | undefined {
  const verdict = readControl(t);
  if (verdict.class === "destructive" || verdict.class === "commit" || verdict.doubt === "agrees") return explainVerdict(verdict);
  const entry = classifyEntry(t);
  return entry.actionClass === "B_reversible_write" ? undefined : entry.why;
}

/** The control that was read: nothing that tells two controls apart has changed. */
const isSame = (a: SemanticElement, b: SemanticElement) => a.key === b.key && a.name === b.name && a.role === b.role && a.dialogName === b.dialogName && a.shows === b.shows && a.href === b.href;

/** The page of one record: its route ends in an identifier, or carries one and shows no form of its own to fill in. */
function isRecordPage(before: PageModel, after: PageModel): boolean {
  const path = generalizeRoute(after.url.split("?")[0]).split("/").filter(Boolean);
  if (path[path.length - 1] === ":id") return true;
  const known = new Set(before.fields.map((f) => f.key));
  const hasForm = after.fields.some((f) => f.inForm && f.inputType !== "search" && !known.has(f.key));
  const carriesId = path.includes(":id") || (after.url.split("?")[1] ?? "").split("&").some((kv) => generalizeRoute(`/${kv.split("=")[1] ?? ""}`) === "/:id");
  return carriesId && !hasForm;
}

/**
 * What discovery saw a click do, when it saw only navigation or disclosure. A new alert or status message ("Project
 * duplicated") means something else happened too, and a record page may be the record the click just wrote, so neither
 * earns evidence. A write that says nothing and leads to a form or a plain screen still looks like navigation here.
 */
export function observedEvidence(before: PageModel, after: PageModel): ActivationEvidence | undefined {
  if (after.alerts.some((x) => !before.alerts.includes(x))) return undefined;
  if ((after.statuses ?? []).some((x) => !(before.statuses ?? []).includes(x))) return undefined;
  if (after.url !== before.url) return isRecordPage(before, after) ? undefined : "navigates";
  if (after.dialogs.length > before.dialogs.length) return "discloses";
  return undefined;
}

function isoDate(daysAhead: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  return d.toISOString().slice(0, 10);
}

/** A field already holds something the application put there (a prefilled amount, a default option). */
export function hasOwnValue(field: SemanticElement): boolean {
  const v = (field.value ?? "").trim();
  return v.length > 0 && !/^(select|choose|--)/i.test(v);
}

/**
 * An alternative value after the application rejected the first one, derived
 * from the validation messages and the field itself. Attempt 0 is the first
 * retry. Still only used to move through forms during discovery.
 */
export function discoveryRetryValue(field: SemanticElement, messages: string[], attempt: number): string | null {
  const text = messages.join(" · ");
  const name = field.name.toLowerCase();
  if (field.role === "combobox" || field.role === "radio") {
    const opts = (field.options ?? []).filter((o) => o && !/^(select|choose|--)/i.test(o));
    return opts[Math.min(attempt + 1, opts.length - 1)] ?? null;
  }
  if (field.role === "checkbox" || field.role === "switch") return null;
  // An example the message itself gives ("as CS-1234", "format: ABC-12", "e.g. 2026-01-31").
  const example = /\b(?:as|like|e\.g\.?|format:?|such as|for example)\s+["'“]?([A-Za-z0-9_][A-Za-z0-9_\-./@]{1,40})["'”]?/i.exec(text);
  if (example && !/^(the|a|an|this|that)$/i.test(example[1])) return example[1].replace(/[.,;:]+$/, "");
  const token = /\b([A-Z]{1,5}-\d{2,8})\b/.exec(text);
  if (token) return token[1];
  if (/snake_case|lowercase letters|underscores/i.test(text)) return attempt === 0 ? "discovery_value" : `discovery_value_${attempt + 1}`;
  const days = /at least (\d+) days/i.exec(text);
  if (days || field.inputType === "date" || /date/.test(name)) return isoDate((days ? Number(days[1]) : 14) + 4 + attempt * 7);
  if (/exceed|maximum|at most|up to|too (high|large|big)|greater than/i.test(text)) return attempt === 0 ? "1" : "0.5";
  if (/minimum|at least (\d+)$|too (low|small)|less than/i.test(text) && (field.inputType === "number" || /amount|quantity|price/.test(name))) return String(100 * (attempt + 1));
  const sentences = /at least (\d+) sentences?/i.exec(text);
  if (sentences) return Array.from({ length: Number(sentences[1]) + 1 }, (_, i) => (i === 0 ? "Entered during Synforma discovery." : "Discovery values are placeholders and are never committed.")).join(" ");
  const chars = /at least (\d+) characters?/i.exec(text);
  if (chars) return "Entered during Synforma discovery. ".repeat(Math.ceil(Number(chars[1]) / 36) + 1).trim();
  if (/email/i.test(text) || field.inputType === "email") return "discovery@example.com";
  if (/number|numeric|digits/i.test(text) || field.inputType === "number") return String(10 * (attempt + 1));
  if (field.role === "textarea") return "Entered during Synforma discovery. Discovery values are placeholders and are never committed.";
  return `Synforma discovery ${attempt + 2}`;
}

/** Values used only to move through forms during discovery. Never committed. */
export function discoveryValue(field: SemanticElement): string | null {
  const name = field.name.toLowerCase();
  if (field.role === "combobox" || field.role === "radio") {
    const opts = (field.options ?? []).filter((o) => o && !/^(select|choose|--|unknown|none)/i.test(o));
    return opts[0] ?? null;
  }
  if (field.role === "checkbox" || field.role === "switch") return null;
  if (field.inputType === "date" || /date/.test(name)) return isoDate(14);
  if (field.inputType === "number" || /amount|value|quantity|price|revenue/.test(name)) return "25000";
  if (field.inputType === "email") return "discovery@example.com";
  if (field.role === "textarea") return "Entered during Synforma discovery.";
  return "Synforma discovery";
}

export async function explore(opts: ExploreOptions): Promise<{ states: DiscoveredState[]; stats: ExploreStats }> {
  const { driver, startUrl, appName, graph, onEvent } = opts;
  const limits = { maxStates: 40, maxDepth: 5, timeBudgetMs: 120_000, maxInstancesPerRoute: 2, ...(opts.limits ?? {}) };
  const started = performance.now();
  const states = new Map<string, DiscoveredState>();
  /** For each state, the end of its path that was done on its own page: what brings a freshly loaded page to it. */
  const stepsOnPage = new Map<string, Step[]>();
  const onPageOf = (state: DiscoveredState) => stepsOnPage.get(state.id) ?? [];
  const visitedUrls = new Set<string>();
  const instancesPerRoute = new Map<string, number>();
  /** Menus already tried elsewhere (same name, same items): global navigation such as a project or account switcher. */
  const seenMenus = new Set<string>();
  const queue: { url: string; depth: number; parentId?: string; via?: Action; path: Action[] }[] = [];
  let stoppedBy: ExploreStats["stoppedBy"] = "exhausted";
  const decisions = { asked: 0, commits: 0 };
  const basePath = startUrl.split("?")[0].replace(/\/$/, "");
  const objects = new Set<string>();

  const appId = nodeId("application", appName);
  upsertNode(graph, { id: appId, type: "application", label: appName, status: "confirmed", confidence: 1, data: { baseUrl: startUrl } });
  emit({ type: "graph", graph });

  function emit(e: ExploreEvent) {
    onEvent?.(e);
  }
  function log(message: string, level: "info" | "warn" = "info") {
    emit({ type: "log", message, level });
  }
  function overBudget(): boolean {
    if (opts.signal?.aborted) {
      stoppedBy = "aborted";
      return true;
    }
    if (states.size >= limits.maxStates) {
      stoppedBy = "state-limit";
      return true;
    }
    if (performance.now() - started > limits.timeBudgetMs) {
      stoppedBy = "time-limit";
      return true;
    }
    return false;
  }
  function inApp(href: string): boolean {
    if (!href.startsWith("/")) return false;
    const path = href.split("?")[0].split("#")[0];
    return path === basePath || path.startsWith(basePath + "/");
  }

  function registerState(page: PageModel, path: Action[], onPage: Step[], depth: number, parentId?: string, via?: Action): DiscoveredState | null {
    if (states.has(page.fingerprint)) return null;
    const route = generalizeRoute(page.url);
    const label = pageStateLabel(page);
    const screenNodeId = nodeId("screen", route, page.dialogs.join(" "), page.fields.length ? (page.fields[0].path.find((p) => /step \d/i.test(p)) ?? "") : "");
    const state: DiscoveredState = {
      id: page.fingerprint,
      label,
      route,
      url: page.url,
      page,
      path,
      depth,
      parentId,
      via,
      revealed: {},
      screenNodeId,
    };
    states.set(state.id, state);
    stepsOnPage.set(state.id, onPage);

    upsertNode(graph, {
      id: screenNodeId,
      type: "screen",
      label,
      description: page.dialogs.length ? `Dialog on ${route}` : route,
      status: "observed",
      confidence: 0.9,
      data: { route, url: page.url, fingerprint: page.fingerprint, fields: page.fields.length, actions: page.actions.length, dialog: page.dialogs[0] ?? null },
    });
    upsertEdge(graph, appId, screenNodeId, "contains");
    if (parentId) {
      const parent = states.get(parentId);
      if (parent) upsertEdge(graph, parent.screenNodeId, screenNodeId, "navigates_to", via?.label);
    }
    // Fields
    for (const f of page.fields) {
      const fid = nodeId("field", route, f.key);
      upsertNode(graph, {
        id: fid,
        type: "field",
        label: f.name,
        description: [f.role, f.inputType, f.required ? "required" : "", f.region ? `in ${f.region}` : ""].filter(Boolean).join(" · "),
        status: "observed",
        confidence: 0.85,
        data: { key: f.key, role: f.role, inputType: f.inputType ?? null, options: f.options ?? null, required: Boolean(f.required), region: f.region ?? null, path: f.path, screen: screenNodeId },
      });
      upsertEdge(graph, screenNodeId, fid, "contains");
    }
    // Actions (group record links)
    let recordLinkAdded = false;
    for (const a of page.actions) {
      if (a.role === "link" && a.href && !a.commit && generalizeRoute(a.href) !== a.href) {
        if (recordLinkAdded) continue;
        recordLinkAdded = true;
        const aid = nodeId("action", route, "open-record");
        upsertNode(graph, { id: aid, type: "action", label: `Open a record from ${page.heading || route}`, status: "observed", confidence: 0.8, data: { role: "link", pattern: generalizeRoute(a.href), screen: screenNodeId } });
        upsertEdge(graph, screenNodeId, aid, "contains");
        continue;
      }
      if (a.role === "link" && hasDestination(a.href) && !inApp(a.href!)) continue;
      const aid = nodeId("action", route, a.key);
      const notTried = notTriedReason(a);
      upsertNode(graph, {
        id: aid,
        type: "action",
        label: a.name,
        description: [a.role, a.commit ? `commit — never executed during discovery (${notTried})` : notTried ? `not tried (${notTried})` : "", a.region ? `in ${a.region}` : ""].filter(Boolean).join(" · "),
        status: "observed",
        confidence: 0.85,
        data: { key: a.key, role: a.role, commit: Boolean(a.commit), ...(notTried ? { notTried } : {}), href: a.href ?? null, region: a.region ?? null, screen: screenNodeId },
      });
      upsertEdge(graph, screenNodeId, aid, "contains");
    }
    // Objects from tables and detail pages
    for (const t of page.tables) {
      const objName = singularize(t.name || page.heading);
      if (!objName) continue;
      const oid = nodeId("object", objName);
      objects.add(oid);
      upsertNode(graph, { id: oid, type: "object", label: objName, description: `Attributes: ${t.headers.join(", ")}`, status: "observed", confidence: 0.75, data: { attributes: t.headers, rows: t.rows } });
      upsertEdge(graph, screenNodeId, oid, "uses", "lists");
    }
    if (page.definitions.length >= 3) {
      const objName = singularize(page.heading ? guessObjectFromRoute(route) : "");
      if (objName) {
        const oid = nodeId("object", objName);
        objects.add(oid);
        upsertNode(graph, { id: oid, type: "object", label: objName, description: `Attributes: ${page.definitions.map((d) => d.label).join(", ")}`, status: "observed", confidence: 0.7, data: { attributes: page.definitions.map((d) => d.label) } });
        upsertEdge(graph, screenNodeId, oid, "uses", "shows");
      }
    }
    emit({ type: "state", state });
    emit({ type: "graph", graph });
    return state;
  }

  async function perform(action: Action, check?: ClickCheck): Promise<ActionResult> {
    const result = await driver.perform(action, check);
    emit({ type: "action", action, result });
    return result;
  }

  /**
   * Activates or fills the control that was read, and no other. `why` is asked again about the live one: the page can have
   * changed since, under the same name or into another control, and the driver would take the nearest one.
   */
  async function act(action: Action, on: SemanticElement, why: (live: SemanticElement) => string | undefined): Promise<ActionResult> {
    return perform(action, ({ model }) => (isSame(model, on) ? (why(model) ?? null) : `"${model.name}" is not the control discovery has read`));
  }
  /** What a step done before has to pass to be done again. */
  const notRepeated = (a: Action) => (m: SemanticElement) =>
    a.kind === "click" || a.kind === "expand" ? (m.role === "button" ? (isFormStep(m, "forward") ? undefined : notOpenedReason(m)) : notTriedReason(m)) : m.role === "checkbox" || m.role === "switch" ? toggleNotTriedReason(m) : notFilledReason(m);
  const notFilledReason = (m: SemanticElement) => (classifyEntry(m).actionClass === "B_reversible_write" ? undefined : classifyEntry(m).why);

  /**
   * Leaves the dialogs of a page without answering any of them: Escape, and where that closes nothing the page is loaded
   * again. What is still open then opens with the page. `fresh`: what had been done on the page is gone.
   */
  async function leaveDialog(page: PageModel): Promise<{ page: PageModel; fresh: boolean }> {
    let current = page;
    for (let i = 0; i < 2 && current.dialogs.length; i++) {
      const escaped = await perform({ kind: "press", value: "Escape", label: `Leave "${current.dialogs[0]}" with Escape` });
      if (!escaped.page || escaped.page.dialogs.length >= current.dialogs.length) break;
      current = escaped.page;
    }
    if (!current.dialogs.length) return { page: current, fresh: false };
    log(`Escape does not close "${current.dialogs[0]}"; loading the page again`);
    return { page: await driver.reload(), fresh: true };
  }

  /** Bring the frame back to a state: open its URL, then repeat what was done on that page (fills, Next clicks) to reach it. */
  async function restore(state: DiscoveredState): Promise<PageModel> {
    let page = await driver.goto(state.url);
    for (const { action, on } of onPageOf(state)) {
      const r = await act(action, on, notRepeated(action));
      if (r.page) page = r.page;
      // Without this step the next one would be done on another screen.
      if (!r.ok) break;
    }
    return page.dialogs.length ? (await leaveDialog(page)).page : page;
  }

  /** The links of a screen that lead into the application, for later: they are opened by their address and not clicked. */
  function queueLinks(state: DiscoveredState, from: PageModel, before: Action[] = []): void {
    for (const a of from.actions) {
      if (a.inDialog || !isFollowed(a) || !inApp(a.href!)) continue;
      const href = a.href!.split("#")[0];
      if (href === from.url) continue;
      const pattern = generalizeRoute(href);
      const isInstance = pattern !== href;
      const count = instancesPerRoute.get(pattern) ?? 0;
      if (isInstance && count >= limits.maxInstancesPerRoute) continue;
      if (visitedUrls.has(href) || queue.some((q) => q.url === href)) continue;
      instancesPerRoute.set(pattern, count + 1);
      const via: Action = { kind: "click", target: a.key, targetName: a.name, targetRole: "link", label: `Open ${a.name}` };
      queue.push({ url: href, depth: state.depth + 1, parentId: state.id, via, path: [...state.path, ...before, via] });
    }
  }

  /** Explore menus, tabs, disclosures and wizard steps within one URL. */
  async function exploreWithin(state: DiscoveredState): Promise<void> {
    let page = state.page;

    // Spontaneous dialog: it is recorded, then left to reach the underlying screen.
    if (page.dialogs.length) {
      const dialogState = state;
      const left = await leaveDialog(page);
      page = left.page;
      if (page.dialogs.length) {
        log(`"${page.dialogs[0]}" opens with the page and stays; only the links beside it are followed`, "warn");
        queueLinks(state, page);
        return;
      }
      const leave: Action = { kind: "wait", label: "Dismiss dialog" };
      const path: Action[] = left.fresh ? [{ kind: "navigate", url: page.url, label: `Open ${page.heading || page.url}` }] : [...state.path, leave];
      const underlying = registerState(page, path, left.fresh ? [] : onPageOf(state), state.depth, dialogState.id, { kind: "click", label: `Dismiss "${dialogState.page.dialogs[0]}"` });
      if (underlying) {
        upsertEdge(graph, dialogState.screenNodeId, underlying.screenNodeId, "navigates_to", "dismiss");
        await exploreWithin(underlying);
      }
      return;
    }

    queueLinks(state, page);

    // Disclosures (collapsed sections) → expand, record revealed fields.
    for (const a of page.actions) {
      if (overBudget()) return;
      if (a.role !== "button" || a.expanded !== false || driverHasPopup(a) || notOpenedReason(a)) continue;
      const before = new Set(page.fields.map((f) => f.key));
      const r = await act({ kind: "expand", target: a.key, targetName: a.name, targetRole: "button", label: `Expand ${a.name}` }, a, notOpenedReason);
      if (!r.ok || !r.page) continue;
      if (r.page.fingerprint !== page.fingerprint && r.page.url === page.url) {
        const revealed = r.page.fields.filter((f) => !before.has(f.key)).map((f) => f.key);
        if (revealed.length) {
          state.revealed[a.name] = revealed;
          log(`Expanding "${a.name}" revealed ${revealed.length} field(s): ${revealed.map((k) => r.page!.fields.find((f) => f.key === k)?.name).join(", ")}`);
          const actionId = nodeId("action", state.route, a.key);
          upsertNode(graph, { id: actionId, type: "action", label: a.name, description: "disclosure", status: "observed", confidence: 0.85, data: { key: a.key, role: "button", disclosure: true, screen: state.screenNodeId } });
          upsertEdge(graph, state.screenNodeId, actionId, "contains");
          for (const key of revealed) {
            const f = r.page.fields.find((x) => x.key === key)!;
            const fid = nodeId("field", state.route, key);
            upsertNode(graph, { id: fid, type: "field", label: f.name, description: [f.role, f.inputType, `revealed by ${a.name}`].filter(Boolean).join(" · "), status: "observed", confidence: 0.85, data: { key, role: f.role, inputType: f.inputType ?? null, options: f.options ?? null, required: Boolean(f.required), region: f.region ?? null, path: f.path, screen: state.screenNodeId, revealedBy: { name: a.name, role: "button", key: a.key } } });
            upsertEdge(graph, state.screenNodeId, fid, "contains");
            upsertEdge(graph, actionId, fid, "reveals");
          }
          emit({ type: "graph", graph });
        }
        page = r.page;
        state.page = page;
      }
    }

    // Toggles → switch each unchecked switch on, record the fields it reveals, switch it back off. One whose words are
    // consequential, or that sits outside a form and so takes effect at once, is recorded with the reason and left alone.
    for (const t of page.fields.filter((f) => f.role === "switch" || f.role === "checkbox")) {
      const notTried = toggleNotTriedReason(t);
      if (notTried) annotateNode(graph, nodeId("field", state.route, t.key), { description: [t.role, t.region ? `in ${t.region}` : "", `not tried (${notTried})`].filter(Boolean).join(" · "), data: { notTried } });
    }
    for (const t of page.fields.filter((f) => (f.role === "switch" || f.role === "checkbox") && !f.checked && !toggleNotTriedReason(f))) {
      if (overBudget()) return;
      const before = new Set(page.fields.map((f) => f.key));
      const on = await act({ kind: "check", target: t.key, targetName: t.name, targetRole: t.role, value: "true", label: `Turn on ${t.name} (discovery)` }, t, toggleNotTriedReason);
      if (!on.ok || !on.page) continue;
      const revealed = on.page.fields.filter((f) => !before.has(f.key)).map((f) => f.key);
      if (revealed.length) {
        state.revealed[t.name] = revealed;
        log(`Turning on "${t.name}" revealed ${revealed.length} field(s): ${revealed.map((k) => on.page!.fields.find((f) => f.key === k)?.name).join(", ")}`);
        const toggleId = nodeId("field", state.route, t.key);
        for (const key of revealed) {
          const f = on.page.fields.find((x) => x.key === key)!;
          const fid = nodeId("field", state.route, key);
          upsertNode(graph, { id: fid, type: "field", label: f.name, description: [f.role, f.inputType, `revealed by ${t.name}`].filter(Boolean).join(" · "), status: "observed", confidence: 0.85, data: { key, role: f.role, inputType: f.inputType ?? null, options: f.options ?? null, required: Boolean(f.required), region: f.region ?? null, path: f.path, screen: state.screenNodeId, revealedBy: { name: t.name, role: t.role, key: t.key } } });
          upsertEdge(graph, state.screenNodeId, fid, "contains");
          if (graph.nodes.some((n) => n.id === toggleId)) upsertEdge(graph, toggleId, fid, "reveals");
        }
        // Remember the revealed fields on the state so the planner can map requirements to them.
        state.page = { ...state.page, fields: [...state.page.fields, ...on.page.fields.filter((f) => revealed.includes(f.key))] };
        emit({ type: "graph", graph });
      }
      const off = await act({ kind: "check", target: t.key, targetName: t.name, targetRole: t.role, value: "false", label: `Turn off ${t.name} (discovery)` }, t, toggleNotTriedReason);
      page = off.page ?? page;
    }

    // Tabs → click each unselected tab; record revealed fields/actions as part of this screen.
    const tabs = page.actions.filter((a) => a.role === "tab");
    for (const tab of tabs) {
      if (overBudget()) return;
      if (tab.expanded) continue;
      const before = new Set(page.fields.map((f) => f.key));
      const openTab: Action = { kind: "click", target: tab.key, targetName: tab.name, targetRole: "tab", label: `Open tab ${tab.name}` };
      const r = await act(openTab, tab, notTriedReason);
      if (!r.ok || !r.page || r.page.url !== page.url) continue;
      const revealed = r.page.fields.filter((f) => !before.has(f.key)).map((f) => f.key);
      const tabId = nodeId("action", state.route, tab.key);
      upsertNode(graph, { id: tabId, type: "action", label: tab.name, description: "tab", status: "observed", confidence: 0.85, data: { key: tab.key, role: "tab", screen: state.screenNodeId } });
      upsertEdge(graph, state.screenNodeId, tabId, "contains");
      if (revealed.length) {
        state.revealed[tab.name] = revealed;
        log(`Tab "${tab.name}" revealed ${revealed.length} field(s)`);
        for (const key of revealed) {
          const f = r.page.fields.find((x) => x.key === key)!;
          const fid = nodeId("field", state.route, key);
          upsertNode(graph, { id: fid, type: "field", label: f.name, description: [f.role, f.inputType, `in tab ${tab.name}`].filter(Boolean).join(" · "), status: "observed", confidence: 0.85, data: { key, role: f.role, inputType: f.inputType ?? null, options: f.options ?? null, required: Boolean(f.required), region: f.region ?? null, path: f.path, screen: state.screenNodeId, revealedBy: { name: tab.name, role: "tab", key: tab.key } } });
          upsertEdge(graph, state.screenNodeId, fid, "contains");
          upsertEdge(graph, tabId, fid, "reveals");
        }
      }
      // Merge the tab's fields into the state's page so the planner sees everything on this screen.
      const merged = mergePages(state.page, r.page);
      state.page = merged;
      page = merged;
      emit({ type: "graph", graph });
      // Links inside tabs.
      queueLinks(state, r.page, [openTab]);
    }

    // Menus → open, enumerate items, try navigational items.
    const menuButtons = page.actions.filter((a) => a.role === "button" && driverHasPopup(a) && !notOpenedReason(a));
    for (const mb of menuButtons) {
      if (overBudget()) return;
      const openMenu: Action = { kind: "click", target: mb.key, targetName: mb.name, targetRole: "button", label: `Open menu ${mb.name}` };
      const opened = await act(openMenu, mb, notOpenedReason);
      if (!opened.ok || !opened.page) continue;
      const items = opened.page.actions.filter((a) => a.role === "menuitem");
      if (!items.length) {
        continue;
      }
      const menuActionId = nodeId("action", state.route, mb.key);
      upsertNode(graph, { id: menuActionId, type: "action", label: mb.name, description: `menu with ${items.length} items`, status: "observed", confidence: 0.85, data: { key: mb.key, role: "button", menu: true, screen: state.screenNodeId } });
      upsertEdge(graph, state.screenNodeId, menuActionId, "contains");
      log(`Menu "${mb.name}" contains: ${items.map((i) => i.name).join(", ")}`);
      for (const item of items) {
        const itemId = nodeId("action", state.route, mb.key, item.key);
        const notTried = notTriedReason(item);
        upsertNode(graph, { id: itemId, type: "action", label: item.name, description: `menu item in ${mb.name}${notTried ? ` · ${item.commit ? "commit · " : ""}not tried (${notTried})` : ""}`, status: "observed", confidence: 0.85, data: { key: item.key, role: "menuitem", menu: mb.name, menuKey: mb.key, commit: Boolean(item.commit), ...(notTried ? { notTried } : {}), screen: state.screenNodeId } });
        upsertEdge(graph, menuActionId, itemId, "reveals");
      }
      // Before any item is tried: the decision model says which ones would commit data. The vocabulary's own commits
      // are never downgraded; an item the model marks as a commit (p ≥ COMMIT_PROBABILITY) is never tried; every
      // assessed item's node carries the calibrated probability instead of the placeholder confidence.
      if (opts.decider) {
        const unsure = items.filter((i) => !notTriedReason(i) && !i.disabled && readControl(i).class !== "safe");
        if (unsure.length) {
          const assessed = await opts.decider.assessCommits({ screen: { heading: page.heading, url: page.url }, context: `The items of the menu "${mb.name}"`, controls: unsure });
          if (assessed) {
            decisions.asked += assessed.length;
            const marked: string[] = [];
            for (const a of assessed) {
              const item = items.find((i) => i.key === a.key);
              if (!item) continue;
              const isCommit = a.commit >= COMMIT_PROBABILITY;
              if (isCommit) {
                item.commit = true;
                item.commitReason = { class: "commit", why: `${opts.decider.name} gave it p ${a.commit.toFixed(2)} of committing data` };
                decisions.commits += 1;
                marked.push(`"${item.name}" (p ${a.commit.toFixed(2)})`);
              }
              annotateNode(graph, nodeId("action", state.route, mb.key, item.key), {
                confidence: isCommit ? a.commit : 1 - a.commit,
                description: `menu item in ${mb.name}${isCommit ? ` · commit (decided by ${opts.decider.name}, p ${a.commit.toFixed(2)})` : ` · p ${a.commit.toFixed(2)} that it commits (${opts.decider.name})`}`,
                data: { commit: isCommit, commitProbability: a.commit, decidedBy: opts.decider.name, ...(isCommit ? { notTried: item.commitReason!.why } : {}) },
              });
            }
            log(`${opts.decider.name} assessed ${assessed.length} item${assessed.length === 1 ? "" : "s"} of "${mb.name}": ${assessed.map((a) => `"${a.name}" ${a.commit.toFixed(2)}`).join(", ")}${marked.length ? ` · not tried: ${marked.join(", ")}` : ""}`);
          } else log(`${opts.decider.name} could not assess the items of "${mb.name}" (${opts.decider.lastError ?? "no answer"}); the vocabulary's classification stands`, "warn");
        }
      }
      emit({ type: "graph", graph });
      const menuSignature = `${mb.name}::${items.map((i) => i.name).join("|")}`;
      if (seenMenus.has(menuSignature)) {
        // The same menu on another screen: global navigation, already tried once. Close it and move on.
        const closed = await perform({ kind: "press", value: "Escape", label: `Close menu ${mb.name}` });
        if (closed.page) page = closed.page;
        continue;
      }
      seenMenus.add(menuSignature);
      // Close the menu, then try each item from a clean state.
      await driver.perform({ kind: "wait", label: "settle", value: "200" });
      for (const item of items) {
        if (overBudget()) {
          log(`Budget exhausted while trying menu "${mb.name}" on ${state.label}`, "warn");
          return;
        }
        if (notTriedReason(item)) continue;
        // Re-open the menu (menus close after selection).
        const current = driver.snapshot().page;
        if (!current.actions.some((a) => a.role === "menuitem" && a.key === item.key)) {
          const reopen = await act(openMenu, mb, notOpenedReason);
          if (!reopen.ok) continue;
        }
        const before = driver.snapshot().page;
        const choose: Action = { kind: "click", target: item.key, targetName: item.name, targetRole: "menuitem", label: `${mb.name} → ${item.name}` };
        const r = await act(choose, item, notTriedReason);
        if (!r.ok || !r.page) continue;
        // The path carries what was observed here, so a run may repeat these clicks as routine.
        const evidence = observedEvidence(before, r.page);
        const itemClick: Action = { ...choose, ...(evidence ? { evidence, evidenceRoute: generalizeRoute(before.url) } : {}) };
        const menuPath: Action[] = [...state.path, { ...openMenu, evidence: "discloses", evidenceRoute: generalizeRoute(before.url) }, itemClick];
        if (r.page.url !== page.url) {
          // Navigated somewhere: register and continue via the queue with the human path.
          const itemId = nodeId("action", state.route, mb.key, item.key);
          const alreadyVisited = visitedUrls.has(r.page.url);
          const target = registerState(r.page, menuPath, [], state.depth + 1, state.id, itemClick);
          const targetScreen = target?.screenNodeId ?? states.get(r.page.fingerprint)?.screenNodeId;
          if (targetScreen) upsertEdge(graph, itemId, targetScreen, "navigates_to");
          visitedUrls.add(r.page.url);
          // A global menu (project switcher, account menu) leads to screens reached anyway; explore a destination once.
          if (target && !alreadyVisited) await exploreWithin(target);
          page = await restore(state);
        } else if (r.page.dialogs.length) {
          const itemId = nodeId("action", state.route, mb.key, item.key);
          const dialogState = registerState(r.page, menuPath, [...onPageOf(state), { action: openMenu, on: mb }, { action: choose, on: item }], state.depth + 1, state.id, itemClick);
          if (dialogState) upsertEdge(graph, itemId, dialogState.screenNodeId, "navigates_to", "opens");
          const left = await leaveDialog(r.page);
          page = left.fresh && onPageOf(state).length ? await restore(state) : left.page;
          // It opens with the page now: nothing behind it can be reached.
          if (page.dialogs.length) return;
        } else {
          page = r.page;
        }
      }
      // A menu left open (a disabled item, a failed click) hides the rest of the screen: close it.
      if (driver.snapshot().page.actions.some((a) => a.role === "menuitem")) {
        const closed = await perform({ kind: "press", value: "Escape", label: `Close menu ${mb.name}` });
        if (closed.page) page = closed.page;
      }
    }

    // Wizard: fill and advance through Next/Continue.
    const nextBtn = page.actions.find((a) => isFormStep(a, "forward"));
    if (!nextBtn && page.actions.some((a) => NEXT_RE.test(a.name))) log(`Wizard on ${state.label}: the forward control is present but disabled, a commit, or named after something Synforma does not know; not advanced`, "warn");
    if (nextBtn && state.depth < limits.maxDepth + 3) {
      log(`Wizard on ${state.label}: advancing through "${nextBtn.name}"`);
      const fills: Step[] = [];
      const fill = async (f: SemanticElement, value: string, label: string): Promise<boolean> => {
        const action: Action = { kind: f.role === "combobox" || f.role === "radio" ? "select" : "type", target: f.key, targetName: f.name, targetRole: f.role, value, label };
        const r = await act(action, f, notFilledReason);
        if (r.ok) fills.push({ action, on: f });
        return r.ok;
      };
      for (const f of page.fields) {
        if (f.role === "checkbox" || f.role === "switch") continue;
        if (!f.required) continue; // Only required fields are needed to advance during discovery.
        if (hasOwnValue(f) || notFilledReason(f)) continue; // Keep what the application prefilled (an amount, a default option).
        const v = discoveryValue(f);
        if (v !== null) await fill(f, v, `Fill ${f.name} (discovery value)`);
      }
      // An entry can turn "Next" into "Next: pay $49.99", so the way forward is read again each time.
      let forward: Step | undefined;
      const goOn = async (): Promise<ActionResult | undefined> => {
        const on = driver.snapshot().page.actions.find((a) => isFormStep(a, "forward"));
        if (!on) {
          log(`Wizard on ${state.label}: what led forward is now called something else, or is gone; not advanced`, "warn");
          return undefined;
        }
        forward = { action: { kind: "click", target: on.key, targetName: on.name, targetRole: "button", label: `Click ${on.name}` }, on };
        return act(forward.action, on, (m) => (isFormStep(m, "forward") ? undefined : "it is no step of the form any more"));
      };
      let r = await goOn();
      // Validation stopped us: refill the invalid fields with values derived from the messages and retry, a few times.
      for (let attempt = 0; attempt < 3 && r?.ok && r.page && r.page.fingerprint === page.fingerprint && r.page.alerts.length; attempt++) {
        const alerts = r.page.alerts;
        log(`Validation on ${state.label}: ${alerts.join(" / ")}`, "warn");
        const invalid = r.page.fields.filter((x) => x.invalid && x.role !== "checkbox" && x.role !== "switch");
        // Some applications flag nothing as invalid and only show the message; then retry every required field.
        const targets = invalid.length ? invalid : r.page.fields.filter((x) => x.required && x.role !== "checkbox" && x.role !== "switch");
        let changed = false;
        for (const f of targets) {
          const v = discoveryRetryValue(f, alerts, attempt);
          if (v === null || v === f.value) continue;
          if (await fill(f, v, `Fill ${f.name} (discovery value, retry ${attempt + 1})`)) changed = true;
        }
        if (!changed) break;
        r = await goOn();
      }
      if (r?.ok && r.page && forward && r.page.fingerprint !== page.fingerprint) {
        const clickNext: Action = { ...forward.action };
        if (r.page.url !== page.url ? observedEvidence(page, r.page) : !r.page.alerts.length) Object.assign(clickNext, { evidence: "navigates", evidenceRoute: generalizeRoute(page.url) });
        const onPage = r.page.url === state.url ? [...onPageOf(state), ...fills, forward] : [];
        const nextState = registerState(r.page, [...state.path, ...fills.map((x) => x.action), clickNext], onPage, state.depth + 1, state.id, clickNext);
        if (nextState) {
          const nextActionId = nodeId("action", state.route, forward.on.key);
          upsertEdge(graph, nextActionId, nextState.screenNodeId, "navigates_to");
          await exploreWithin(nextState);
        }
      }
    }
  }

  // ─────────────── main loop ───────────────
  queue.push({ url: startUrl, depth: 0, path: [{ kind: "navigate", url: startUrl, label: `Open ${appName}` }] });
  while (queue.length) {
    if (overBudget()) break;
    const item = queue.shift()!;
    if (visitedUrls.has(item.url)) continue;
    if (item.depth > limits.maxDepth) continue;
    visitedUrls.add(item.url);
    log(`Visiting ${item.url}`);
    let page: PageModel;
    try {
      page = await driver.goto(item.url);
    } catch (e) {
      log(`Failed to open ${item.url}: ${e instanceof Error ? e.message : String(e)}`, "warn");
      continue;
    }
    const state = registerState(page, item.path, [], item.depth, item.parentId, item.via);
    if (!state) continue;
    if (item.parentId && item.via) {
      const parent = states.get(item.parentId);
      if (parent) {
        const parentRoute = parent.route;
        const viaKey = item.via.target;
        if (viaKey) {
          const viaId = generalizeRoute(item.via.targetName ?? "") !== item.via.targetName ? nodeId("action", parentRoute, "open-record") : nodeId("action", parentRoute, viaKey);
          if (graph.nodes.some((n) => n.id === viaId)) upsertEdge(graph, viaId, state.screenNodeId, "navigates_to");
          else {
            const rec = nodeId("action", parentRoute, "open-record");
            if (graph.nodes.some((n) => n.id === rec) && state.route.includes(":id")) upsertEdge(graph, rec, state.screenNodeId, "navigates_to");
          }
        }
      }
    }
    await exploreWithin(state);
  }

  const stats: ExploreStats = {
    screens: graph.nodes.filter((n) => n.type === "screen").length,
    actions: graph.nodes.filter((n) => n.type === "action").length,
    fields: graph.nodes.filter((n) => n.type === "field").length,
    objects: graph.nodes.filter((n) => n.type === "object").length,
    statesVisited: states.size,
    durationMs: performance.now() - started,
    stoppedBy,
    decisions,
  };
  emit({ type: "done", stats });
  return { states: Array.from(states.values()), stats };
}

function driverHasPopup(a: SemanticElement): boolean {
  if (a.popup) return true;
  // Fallback for applications that omit aria-haspopup: menu buttons are usually named Actions/More/Options.
  return a.expanded !== undefined && /\b(actions?|options?|more|menu)\b/i.test(a.name);
}

function mergePages(a: PageModel, b: PageModel): PageModel {
  const keys = new Set(a.elements.map((e) => e.key));
  const extra = b.elements.filter((e) => !keys.has(e.key));
  const elements = [...a.elements, ...extra];
  return {
    ...a,
    elements,
    fields: elements.filter((m) => ["textbox", "textarea", "combobox", "checkbox", "radio", "switch"].includes(m.role)),
    actions: elements.filter((m) => ["button", "link", "menuitem", "tab"].includes(m.role)),
    tables: [...a.tables, ...b.tables.filter((t) => !a.tables.some((x) => x.name === t.name))],
    definitions: [...a.definitions, ...b.definitions.filter((d) => !a.definitions.some((x) => x.label === d.label))],
  };
}

export function singularize(name: string): string {
  const n = name.trim().replace(/^(all|my|recent)\s+/i, "");
  if (!n) return "";
  if (/ies$/i.test(n)) return n.replace(/ies$/i, "y");
  if (/(ses|xes|ches|shes)$/i.test(n)) return n.replace(/es$/i, "");
  if (/s$/i.test(n) && !/ss$/i.test(n)) return n.replace(/s$/i, "");
  return n;
}

function guessObjectFromRoute(route: string): string {
  const segs = route.split("?")[0].split("/").filter(Boolean);
  const idx = segs.indexOf(":id");
  if (idx > 0) return capitalize(singularize(segs[idx - 1]));
  return "";
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

export { slug as slugify };
