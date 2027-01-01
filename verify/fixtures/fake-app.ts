/**
 * An application without a browser for the runner's unit specs: a page model the spec changes as it likes, resolved and
 * re-grounded the way IframeDriver does it (exact key first, then the real `ground`), with every click logged.
 */
import { ground } from "../../lib/synforma/interaction/grounding";
import type { ClickCheck, IframeDriver } from "../../lib/synforma/interaction/driver";
import type { Action, ActionResult, ElementRole, PageModel, SemanticElement } from "../../lib/synforma/types";
import { classifyControl, explainVerdict } from "../../lib/synforma/interaction/vocabulary";

const ACTION_ROLES = ["button", "link", "menuitem", "tab"];
const FIELD_ROLES = ["textbox", "textarea", "combobox", "checkbox", "radio", "switch"];

/** An element as a snapshot would describe it: the key from role and name, the commit side from the vocabulary. A field stands in a form unless a spec says that it does not. */
export function element(name: string, role: ElementRole, extra: Partial<SemanticElement> = {}): SemanticElement {
  const v = classifyControl({ name, role, dialogName: extra.dialogName, href: role === "link" ? (extra.href ?? "") : undefined });
  const commit = v.class === "commit" || v.class === "destructive";
  return { key: `${role}:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, role, name, visible: true, path: [], ...(commit ? { commit: true, commitReason: { class: v.class as "commit" | "destructive", why: explainVerdict(v) } } : {}), ...(extra.dialogName ? { inDialog: true } : {}), ...(FIELD_ROLES.includes(role) ? { inForm: true } : {}), ...extra };
}

export function pageWith(elements: SemanticElement[], extra: Partial<PageModel> = {}): PageModel {
  return { url: "/app", title: "App", heading: "App", headings: ["App"], landmarks: [], elements, fields: elements.filter((e) => FIELD_ROLES.includes(e.role)), actions: elements.filter((e) => ACTION_ROLES.includes(e.role)), alerts: [], dialogs: [], tables: [], definitions: [], fingerprint: "f", capturedAt: 0, ...extra };
}

export interface FakeApp {
  page: PageModel;
  /** Names clicked, with the dialog they were in. */
  clicked: string[];
  /** Shows other elements; keeps the address unless one is given. */
  show(elements: SemanticElement[], extra?: Partial<PageModel>): void;
  driver: IframeDriver;
}

/**
 * `onClick` changes the app after a click (a returned string is the driver's error); `beforeClick` runs while the cursor
 * travels, after the first look and before the second; `onEntry` is the application's reaction to a filled field (a
 * returned string: the field did not take it).
 */
export function fakeApp(first: PageModel, onClick: (name: string, app: FakeApp) => string | void = () => {}, beforeClick: (app: FakeApp) => void = () => {}, onEntry: (name: string, app: FakeApp) => string | void = () => {}): FakeApp {
  const resolve = (a: Action) => {
    const exact = app.page.elements.find((e) => e.key === a.target && !e.disabled);
    if (exact) return { model: exact, regrounded: false, reasons: ["exact semantic key"], url: app.page.url };
    const kind = ["type", "select", "check"].includes(a.kind) ? "field" : "action";
    const hit = a.targetName ? ground({ name: a.targetName, role: a.targetRole, kind, commit: a.targetCommit, region: a.targetRegion }, app.page) : null;
    return hit && { model: hit.element, regrounded: true, reasons: hit.reasons, url: app.page.url };
  };
  const app: FakeApp = {
    page: first,
    clicked: [],
    show: (elements, extra = {}) => { app.page = pageWith(elements, { url: app.page.url, ...extra }); },
    driver: {
      paceMs: 0,
      snapshot: () => ({ page: app.page, elements: new Map(app.page.elements.map((e) => [e.key, {}])) }),
      locate: resolve,
      waitForSettle: async () => {},
      goto: async (url: string) => { app.page = { ...app.page, url }; return app.page; },
      perform: async (action: Action, check?: ClickCheck): Promise<ActionResult> => {
        const fail = (error: string, extra: Partial<ActionResult> = {}): ActionResult => ({ ok: false, action, error, durationMs: 1, ...extra });
        if (action.kind === "navigate") app.page = { ...app.page, url: action.url! };
        if (["navigate", "press", "wait"].includes(action.kind)) return { ok: true, action, page: app.page, durationMs: 1 };
        beforeClick(app);
        const live = resolve(action);
        if (!live) return fail(`Could not find an element for "${action.targetName}"`);
        const { model } = live;
        const refusal = check?.(live);
        if (refusal) return fail(refusal, { refused: true });
        if (action.kind === "click" || action.kind === "expand") {
          app.clicked.push(model.dialogName ? `${model.name} [in "${model.dialogName}"]` : model.name);
          const error = onClick(model.name, app);
          if (error) return fail(error);
        } else {
          const set = action.kind === "check" ? { checked: action.value !== "false", invalid: false } : { value: action.value, invalid: false };
          const next = pageWith(app.page.elements.map((e) => (e.key === model.key ? { ...e, ...set } : e)));
          const was = app.page;
          app.page = { ...app.page, elements: next.elements, fields: next.fields, actions: next.actions };
          const error = onEntry(model.name, app);
          if (error) {
            app.page = was;
            return fail(error);
          }
        }
        return { ok: true, action, page: app.page, durationMs: 1, regrounded: live.regrounded, regroundedTo: live.regrounded ? model.key : undefined, regroundedToName: live.regrounded ? model.name : undefined };
      },
    } as unknown as IframeDriver,
  };
  return app;
}
