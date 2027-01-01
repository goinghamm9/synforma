import type { ElementRole, PageModel, SemanticElement } from "../types";
import { accessibleDescription, accessibleName, groupName, groupNames, isFormControl, shownBeside } from "./accessible-name";
import { hashString, normalizeText, slug } from "./text";
import { classifyControl, DIALOG_NAME_SEPARATOR, explainVerdict, type ControlDescription } from "./vocabulary";

/**
 * Universal Interaction Layer — DOM observer.
 *
 * Produces a semantic PageModel from a live Document. Works on any web
 * application that uses reasonable HTML semantics and ARIA. Nothing here is
 * specific to the sandbox application.
 */

export interface Snapshot {
  page: PageModel;
  /** Semantic key → live element. Not serializable; valid until the DOM changes. */
  elements: Map<string, Element>;
}

const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "summary",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  "[role='menuitemcheckbox']",
  "[role='menuitemradio']",
  "[role='tab']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='switch']",
  "[role='combobox']",
  "[role='option']",
  "[role='textbox']",
].join(",");

const FIELD_ROLES = new Set<ElementRole>(["textbox", "textarea", "combobox", "checkbox", "radio", "switch"]);

const DIALOG_SELECTOR = "[role='dialog'],[role='alertdialog'],dialog[open]";

/** What a dialog is called that has no name and no heading. */
const NAMELESS_DIALOG = "Dialog";

const ID_SEGMENT_RE = /^([A-Z]{1,4}-\d+|\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,})$/i;

export function generalizeRoute(url: string): string {
  const [path, query] = url.split("?");
  const segments = path
    .split("/")
    .map((s) => (ID_SEGMENT_RE.test(s) ? ":id" : s))
    .join("/");
  if (!query) return segments;
  const params = query
    .split("&")
    .map((kv) => kv.split("=")[0])
    .filter(Boolean)
    .sort()
    .map((k) => `${k}=:v`)
    .join("&");
  return params ? `${segments}?${params}` : segments;
}

function roleOf(el: Element): ElementRole {
  const explicit = (el.getAttribute("role") ?? "").toLowerCase();
  if (explicit) {
    switch (explicit) {
      case "button":
      case "link":
      case "textbox":
      case "combobox":
      case "checkbox":
      case "radio":
      case "switch":
      case "tab":
      case "menu":
      case "dialog":
      case "heading":
      case "option":
      case "alert":
      case "row":
      case "cell":
        return explicit;
      case "menuitem":
      case "menuitemcheckbox":
      case "menuitemradio":
        return "menuitem";
      case "alertdialog":
        return "dialog";
      default:
        break;
    }
  }
  const tag = el.tagName.toLowerCase();
  if (tag === "a") return "link";
  if (tag === "button" || tag === "summary") return "button";
  if (tag === "select") return "combobox";
  if (tag === "textarea") return "textarea";
  if (tag === "input") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "submit" || type === "button" || type === "reset") return "button";
    return "textbox";
  }
  if (/^h[1-6]$/.test(tag)) return "heading";
  return "unknown";
}

/** Rendered on screen, ignoring aria-hidden (used for headings behind a modal). */
export function isRendered(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  if (el.closest("[hidden], next-route-announcer, nextjs-portal, #__next-route-announcer__")) return false;
  const style = view.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

export function isVisible(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  if (el.closest("[aria-hidden='true'], [hidden], [inert], next-route-announcer, nextjs-portal, #__next-route-announcer__")) return false;
  const style = view.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
  const rects = el.getClientRects();
  if (rects.length === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

type Sees = (el: Element) => boolean;

/**
 * The parts of a page that a modal dialog hides from everybody else. They are found the way they are hidden: from the body
 * down, everything that holds neither the dialog nor a live region, which has to go on speaking.
 */
function coveredBy(doc: Document, dialogs: Element[]): Element[] {
  if (!dialogs.length || !doc.body) return [];
  const kept = [...dialogs, ...Array.from(doc.querySelectorAll("[aria-live]"))];
  const below = (node: Element): Element[] =>
    Array.from(node.children).flatMap((child) => (child.matches("[aria-hidden='true'], [inert]") ? [child] : kept.some((k) => child !== k && child.contains(k)) ? below(child) : []));
  return below(doc.body);
}

/** Whether an element would be seen if the dialogs were gone. Covered is not gone: a form behind a dialog still holds its values. */
function seenBehind(dialogs: Element[], covers: Element[]): Sees {
  return (el) => {
    if (dialogs.some((d) => d.contains(el)) || !isRendered(el)) return false;
    for (let node = el.closest("[aria-hidden='true'], [inert]"); node; node = node.parentElement?.closest("[aria-hidden='true'], [inert]") ?? null) if (!covers.includes(node)) return false;
    return el.ownerDocument.defaultView?.getComputedStyle(el).opacity !== "0";
  };
}

/**
 * The box or the radio button behind a styled label: the application hides the input itself and shows its label, which
 * ticks it. What is hidden from everybody (aria-hidden, inert) stays hidden.
 */
function hasVisibleLabel(el: Element, doc: Document, sees: Sees): boolean {
  if (el.tagName.toLowerCase() !== "input" || !/^(checkbox|radio)$/.test((el as HTMLInputElement).type) || el.matches("[aria-hidden='true'], [inert]") || el.closest("[hidden]")) return false;
  const label = el.closest("label") ?? (el.id ? doc.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null);
  return Boolean(label && sees(label));
}

/** The buttons of a radio group an application has built itself: the ones in the same group. */
export function customRadios(el: Element): Element[] {
  const group = el.closest("[role='radiogroup']") ?? el.closest("fieldset, [role='group']") ?? el.parentElement;
  return group ? Array.from(group.querySelectorAll("[role='radio']")).filter((r) => r.tagName.toLowerCase() !== "input") : [el];
}

const isOff = (el: Element) => el.matches(":disabled") || Boolean(el.closest("[aria-disabled='true']"));
/** Whether the form lets nobody change a control: disabled itself or with its fieldset, or for reading only. */
export const notChangeable = (el: Element) => isOff(el) || (el as HTMLInputElement).readOnly === true || el.getAttribute("aria-readonly") === "true";

function landmarkLabel(el: Element, doc: Document): string | null {
  const tag = el.tagName.toLowerCase();
  const role = (el.getAttribute("role") ?? "").toLowerCase();
  const aria = el.getAttribute("aria-label");
  const isLandmark =
    ["main", "nav", "header", "footer", "aside", "form", "dialog"].includes(tag) ||
    ["main", "navigation", "banner", "contentinfo", "complementary", "form", "region", "dialog", "alertdialog", "search"].includes(role);
  if (!isLandmark) return null;
  if (aria) return aria;
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const t = labelledBy
      .split(/\s+/)
      .map((id) => doc.getElementById(id)?.textContent ?? "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (t) return t;
  }
  if (tag === "dialog" || role === "dialog" || role === "alertdialog") return "dialog";
  return tag === "main" || role === "main" ? "main" : null;
}

function headingText(h: Element): string {
  return (h.textContent ?? "").replace(/\s+/g, " ").trim();
}

const HEADINGS = "h1,h2,h3,h4,h5,h6,[role='heading']";
const precedes = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

/** One name on the way from an element up to the document, and the element it is taken from. */
interface Above {
  text: string;
  /** `heading`: a heading · `referred`: a landmark named by other text of the screen · `name`: a name of its own, or a tab's. */
  by: "heading" | "referred" | "name";
  from: Element;
  /** Not in `SemanticElement.path`, by which controls are told apart. */
  aside?: boolean;
}

/** What stands above an element, from outermost to innermost: landmarks, preceding headings, disclosure/tab labels. */
function namesAbove(el: Element, doc: Document, sees: Sees): Above[] {
  const path: Above[] = [];
  const seen = new Set<Element>();
  let node: Element | null = el.parentElement;
  while (node && node !== doc.documentElement) {
    const local: Above[] = [];
    // Disclosure content: an element elsewhere controls this container.
    if (node.id) {
      const controller = doc.querySelector(`[aria-controls="${CSS.escape(node.id)}"]`);
      if (controller && controller !== el && !controller.contains(el)) {
        const n = accessibleName(controller, doc);
        if (n) local.push({ text: n, by: "name", from: node });
      }
    }
    const lm = landmarkLabel(node, doc);
    const label = node.getAttribute("aria-label");
    if (lm && lm !== "main") local.push({ text: lm, by: !label && node.hasAttribute("aria-labelledby") ? "referred" : "name", from: node });
    else if (label && node.tagName.toLowerCase() === "section") local.push({ text: label, by: "name", from: node, aside: true });
    // Nearest preceding heading inside this container (not containing the element).
    const headings = Array.from(node.querySelectorAll(HEADINGS)).filter(
      (h) => !seen.has(h) && !h.contains(el) && precedes(h, el) && sees(h),
    );
    if (headings.length) {
      const h = headings[headings.length - 1];
      local.push({ text: headingText(h), by: "heading", from: h });
      headings.forEach((x) => seen.add(x));
    }
    if (local.length) path.unshift(...local);
    node = node.parentElement;
  }
  return path.filter((p) => p.text);
}

/** Without consecutive repeats. */
const textsOf = (names: Above[]) => names.map((n) => n.text).filter((t, i, all) => all[i - 1] !== t);

/**
 * Tells what stands over the whole screen from what stands over a part of it, by structure and never by its words. A
 * heading stands over a field that follows it in its part of the document, up to the next heading of its rank or a higher
 * one; its part is the nearest container with a field in it. The heading, or the text a landmark refers to for its name,
 * that stands over every field is the screen's own. What a tab or a button shows is a part of the screen, whatever it
 * holds. A name of its own (`aria-label`) is always read. A screen without fields has only its first h1.
 *
 * `choices` are toggle buttons and tabs that show nothing: a value is made with them, so they count like fields. `menus`
 * are buttons that open a menu, and what stands in a menu or a list. They mark a heading's part, because a value can be
 * made there, but do not count among every field: a menu in the page's header would make every step's heading a part's,
 * and a list would change what a heading is while it is open.
 */
function standing(doc: Document, sees: Sees, fields: Element[], choices: Element[], menus: Element[]): (names: Above[]) => string[] {
  const every = [...fields, ...choices];
  const marks = [...every, ...menus];
  const headings = Array.from(doc.querySelectorAll(HEADINGS)).filter(sees);
  const first = headings.find((h) => h.tagName.toLowerCase() === "h1");
  const rank = (h: Element) => Number(h.getAttribute("aria-level") ?? /^h([1-6])$/i.exec(h.tagName)?.[1] ?? 2);
  const partOf = (h: Element) => {
    let part = h.parentElement;
    while (part && !marks.some((f) => part!.contains(f))) part = part.parentElement;
    return part;
  };
  const parts = new Map(headings.map((h) => [h, partOf(h)]));
  const over = (h: Element, f: Element) => Boolean(parts.get(h)?.contains(f)) && precedes(h, f);
  const standsOver = (h: Element, f: Element) => over(h, f) && !headings.some((k) => k !== h && precedes(h, k) && rank(k) <= rank(h) && over(k, f));
  const shownByControl = (el: Element) => {
    for (let node: Element | null = el; node && !node.matches(DIALOG_SELECTOR); node = node.parentElement) {
      const controller = node.id ? doc.querySelector(`[aria-controls~="${CSS.escape(node.id)}"]`) : null;
      if (node.getAttribute("role") === "tabpanel" || (controller && !controller.contains(el))) return true;
    }
    return false;
  };
  const known = new Map<Element, boolean>();
  const isOwn = ({ by, from }: Above): boolean => {
    if (by === "name") return false;
    if (!fields.length) return by === "heading" ? from === first : Boolean(first?.id && (from.getAttribute("aria-labelledby") ?? "").split(/\s+/).includes(first.id));
    const own = known.get(from) ?? (!shownByControl(from) && every.every((f) => (by === "heading" ? standsOver(from, f) : from.contains(f))));
    known.set(from, own);
    return own;
  };
  return (names) => textsOf(names.filter((n) => !isOwn(n)));
}

/** Accessible name of a dialog: aria-labelledby, aria-label, else its first heading. */
function dialogNameOf(d: Element, doc: Document): string {
  const labelledBy = (d.getAttribute("aria-labelledby") ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => doc.getElementById(id)?.textContent ?? "")
    .join(" ");
  const t = labelledBy.trim() || d.getAttribute("aria-label") || d.querySelector("h1,h2,h3,h4,h5,h6,[role='heading']")?.textContent || "";
  return t.replace(/\s+/g, " ").trim();
}

/**
 * What a dialog says it is about, for judging the buttons in it: its accessible name and its first heading. An
 * aria-label "Confirmation" must not hide the heading "Delete all records?".
 */
function dialogTitleOf(d: Element, doc: Document): string {
  const name = dialogNameOf(d, doc);
  const first = d.querySelector("h1,h2,h3,h4,h5,h6,[role='heading']");
  const heading = first ? headingText(first) : "";
  return heading && !normalizeText(name).includes(normalizeText(heading)) ? [name, heading].join(DIALOG_NAME_SEPARATOR) : name;
}

/** What a dialog holds besides its own words: what is entered or chosen, and its buttons, whose labels can be values too. */
const NOT_ITS_TEXT = "input,textarea,select,datalist,output,button,script,style,template,[contenteditable]:not([contenteditable='false']),[role='button'],[role='textbox'],[role='searchbox'],[role='combobox'],[role='listbox'],[role='spinbutton'],[role='slider'],[role='menu']";
const DIALOG_TEXT_LENGTH = 600;

/**
 * The text of the dialog a control sits in, for a person who is asked to answer it: what it says under its title, in
 * plain words and no longer than a request can hold. Read from the live page when it is asked for, and not part of a
 * snapshot, because a dialog can repeat what somebody entered. What a field holds is left out.
 */
export function dialogTextAt(el: Element | undefined): string | undefined {
  const dialog = el?.closest?.(DIALOG_SELECTOR);
  if (!dialog) return undefined;
  const doc = dialog.ownerDocument;
  const title = normalizeText(dialogNameOf(dialog, doc));
  const parts: string[] = [];
  const walk = (node: Element) => {
    const style = doc.defaultView?.getComputedStyle(node);
    if (node.matches(NOT_ITS_TEXT) || node.hasAttribute("hidden") || style?.display === "none" || style?.visibility === "hidden") return;
    if (node.matches(HEADINGS) && normalizeText(headingText(node)) === title) return;
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) parts.push(child.textContent ?? "");
      else if (child.nodeType === 1) walk(child as Element);
    }
    // Without this the last word of one paragraph runs into the first of the next.
    if (!/^(a|abbr|b|code|em|i|mark|small|span|strong|sub|sup|u)$/i.test(node.tagName)) parts.push(" ");
  };
  walk(dialog);
  const text = parts.join("").replace(/\s+/g, " ").trim();
  return text.length > DIALOG_TEXT_LENGTH ? `${text.slice(0, DIALOG_TEXT_LENGTH).replace(/\s+\S*$/, "")} …` : text || undefined;
}

/** The commit side of a button, a menu item or a link; undefined when its words do not put it there. */
function classifyCommit(control: ControlDescription, el: Element): SemanticElement["commitReason"] {
  const verdict = classifyControl({ ...control, submit: el.getAttribute("type") === "submit", href: control.role === "link" ? (el.getAttribute("href") ?? "") : undefined });
  if (verdict.class !== "destructive" && verdict.class !== "commit") return undefined;
  return { class: verdict.class, why: explainVerdict(verdict) };
}

/** An option nobody can choose: disabled itself or with its group. */
export function optionDisabled(o: HTMLOptionElement): boolean {
  return o.disabled || (o.parentElement?.tagName.toLowerCase() === "optgroup" && (o.parentElement as HTMLOptGroupElement).disabled);
}

/** Lists the choices the application has disabled. Grounding still reads all of them. */
function noteDisabled(model: SemanticElement, options: { text: string; disabled: boolean }[]): void {
  const off = options.filter((o) => o.disabled && !options.some((x) => x.text === o.text && !x.disabled)).map((o) => o.text);
  if (off.length) model.disabledOptions = off;
}

/** `behind`: read what the open dialogs cover instead, for `PageModel.behind`. */
export function snapshotDocument(doc: Document, url: string, behind = false): Snapshot {
  const elements = new Map<string, Element>();
  const models: SemanticElement[] = [];
  const above = new Map<SemanticElement, Above[]>();
  const keyCounts = new Map<string, number>();

  const openDialogs = Array.from(doc.querySelectorAll(DIALOG_SELECTOR)).filter(isVisible);
  const covers = coveredBy(doc, openDialogs);
  const sees = behind ? seenBehind(openDialogs, covers) : isVisible;
  const dialogTitles = openDialogs.map((d) => dialogNameOf(d, doc) || NAMELESS_DIALOG);

  const nodes = Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR));
  const radioGroupsSeen = new Set<string>();
  const customSeen = new Set<Element>();

  for (const el of nodes) {
    const role = roleOf(el);
    if (role === "unknown" || role === "heading") continue;
    const visible = sees(el) || hasVisibleLabel(el, doc, sees);
    if (!visible) continue;
    // Skip elements that are only containers of other interactive elements (e.g. a link wrapping a button).
    let name = accessibleName(el, doc);
    if (role === "radio") {
      const input = el as HTMLInputElement;
      if (!isFormControl(el)) {
        // Buttons with the role of a radio button are one field, like native ones.
        if (customSeen.has(el)) continue;
        const members = customRadios(el);
        members.forEach((m) => customSeen.add(m));
        const named = members.map((m) => ({ text: accessibleName(m, doc), disabled: isOff(m), on: m.getAttribute("aria-checked") === "true" || m.getAttribute("data-state") === "checked" })).filter((m) => m.text);
        const model = buildModel(el, role, groupName(el, doc) || name, doc, visible, {});
        Object.assign(model, { options: named.map((m) => m.text), value: named.find((m) => m.on)?.text ?? "" });
        noteDisabled(model, named);
        if (!named.every((m) => m.disabled)) delete model.disabled;
        const shown = el.closest("[role='radiogroup']");
        if (shown?.getAttribute("aria-required") === "true") model.required = true;
        if (shown?.getAttribute("aria-invalid") === "true") model.invalid = true;
        register(model, el);
        continue;
      }
      const gname = groupName(el, doc) || input.name || name;
      if (input.name && radioGroupsSeen.has(input.name)) continue;
      if (input.name) radioGroupsSeen.add(input.name);
      const group = input.name ? Array.from(doc.querySelectorAll(`input[type='radio'][name="${CSS.escape(input.name)}"]`)) : [el];
      const options = group.map((r) => accessibleName(r, doc)).filter(Boolean);
      const checked = group.find((r) => (r as HTMLInputElement).checked);
      name = gname;
      const model = buildModel(el, role, name, doc, visible, {
        options,
        value: checked ? accessibleName(checked, doc) : "",
      });
      noteDisabled(model, group.map((r) => ({ text: accessibleName(r, doc), disabled: isOff(r) })));
      // The model is built on the first choice; the group is disabled only when every choice is.
      if (!group.every(isOff)) delete model.disabled;
      if (group.some((r) => r.hasAttribute("required"))) model.required = true;
      register(model, el);
      continue;
    }
    if (!name) {
      // Unnamed control: try the nearest heading as a last resort so it still appears.
      name = role === "textbox" || role === "textarea" || role === "combobox" ? "Unlabeled field" : "Unlabeled control";
    }
    const model = buildModel(el, role, name, doc, visible, {});
    register(model, el);
  }

  function register(model: SemanticElement, el: Element) {
    const base = `${model.role}:${slug(model.name) || "unnamed"}`;
    let key = base;
    if (keyCounts.has(base)) {
      const withRegion = model.region ? `${base}@${slug(model.region)}` : base;
      key = withRegion;
      if (keyCounts.has(withRegion) || withRegion === base) {
        const n = (keyCounts.get(withRegion) ?? keyCounts.get(base) ?? 0) + 1;
        key = `${withRegion}#${n}`;
      }
    }
    keyCounts.set(base, (keyCounts.get(base) ?? 0) + 1);
    if (key !== base) keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
    model.key = key;
    elements.set(key, el);
    models.push(model);
  }

  function buildModel(
    el: Element,
    role: ElementRole,
    name: string,
    d: Document,
    visible: boolean,
    extra: { options?: string[]; value?: string },
  ): SemanticElement {
    const names = namesAbove(el, d, sees);
    const path = textsOf(names.filter((n) => !n.aside));
    const rect = el.getBoundingClientRect();
    const dialog = el.closest(DIALOG_SELECTOR);
    const inDialog = Boolean(dialog);
    const model: SemanticElement = {
      key: "",
      role,
      name,
      visible,
      path,
      region: path.length ? path[path.length - 1] : undefined,
      rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      inDialog,
    };
    above.set(model, names);
    // One without a name says nothing about what agreeing to it does, which is not the same as no dialog.
    const dialogName = dialog ? dialogTitleOf(dialog, d) || NAMELESS_DIALOG : "";
    if (dialogName) model.dialogName = dialogName;
    const shows = role === "button" || role === "link" || role === "menuitem" ? shownBeside(el, name) : undefined;
    if (shows) model.shows = shows;
    if (el.closest("form,[role='form']") || (el as HTMLInputElement).form) model.inForm = true;
    const desc = accessibleDescription(el, d);
    if (desc) model.description = desc;
    if (isOff(el)) model.disabled = true;
    else if (notChangeable(el)) model.readOnly = true;
    if (FIELD_ROLES.has(role)) {
      const groups = groupNames(el, d);
      if (groups.length) model.group = groups[0];
      if (groups.length > 1) model.outerGroups = groups.slice(1);
    }
    const invalid = el.getAttribute("aria-invalid") === "true";
    if (invalid) model.invalid = true;
    const expanded = el.getAttribute("aria-expanded");
    if (expanded !== null) model.expanded = expanded === "true";
    const pressed = el.getAttribute("aria-pressed");
    if (pressed !== null) model.pressed = pressed === "true";
    // An item of a menu that is ticked or not is a value, whatever it is called.
    if (role === "menuitem" && /^menuitem(radio|checkbox)$/i.test(el.getAttribute("role") ?? "")) model.checked = el.getAttribute("aria-checked") === "true";
    if (role === "tab") {
      model.expanded = el.getAttribute("aria-selected") === "true";
      const panel = d.getElementById(el.getAttribute("aria-controls") ?? "");
      if (panel && (panel.querySelector("input, select, textarea, button, a[href]") || headingText(panel))) model.panel = true;
    }
    if (el.hasAttribute("required") || el.getAttribute("aria-required") === "true") model.required = true;
    if (role === "link") {
      const href = (el as HTMLAnchorElement).getAttribute("href") ?? "";
      model.href = href;
      const reason = classifyCommit({ name, shows, role, dialogName }, el);
      if (reason) {
        model.commit = true;
        model.commitReason = reason;
      }
    }
    if (isFormControl(el)) {
      const input = el as HTMLInputElement;
      const tag = el.tagName.toLowerCase();
      if (tag === "input") model.inputType = (input.type || "text").toLowerCase();
      if (tag === "select") {
        const select = el as HTMLSelectElement;
        model.options = Array.from(select.options).map((o) => o.text.trim());
        model.value = Array.from(select.selectedOptions).map((o) => o.text.trim()).join("; ");
        if (select.multiple) model.multiple = true;
        const blank = Array.from(select.options).filter((o) => o.value === "" || o.hidden).map((o) => o.text.trim());
        if (blank.length) model.blankOptions = blank;
        noteDisabled(model, Array.from(select.options).map((o) => ({ text: o.text.trim(), disabled: optionDisabled(o) })));
      } else if (role === "switch" && tag === "input") {
        model.checked = input.checked;
      } else if (role === "checkbox") {
        model.checked = input.checked;
        const g = groupName(el, d);
        if (g) model.description = model.description ? `${g} · ${model.description}` : g;
      } else if (role === "radio") {
        model.options = extra.options;
        model.value = extra.value;
      } else {
        model.value = input.value ?? "";
      }
    } else if (role === "checkbox" || role === "switch") {
      model.checked = el.getAttribute("aria-checked") === "true" || el.getAttribute("data-state") === "checked";
    }
    if (role === "button" || role === "menuitem") {
      const reason = classifyCommit({ name, shows, role, dialogName }, el);
      model.commit = Boolean(reason);
      if (reason) model.commitReason = reason;
      if (el.getAttribute("aria-haspopup")) {
        model.popup = true;
        model.expanded = el.getAttribute("aria-expanded") === "true";
      }
    }
    return model;
  }

  const headingEls = Array.from(doc.querySelectorAll("h1,h2,h3,h4,[role='heading']")).filter(isRendered);
  const h1 = headingEls.find((h) => h.tagName.toLowerCase() === "h1");
  const heading = h1 ? headingText(h1) : (doc.title || "").trim();
  const secondaryHeadings = headingEls.filter((h) => h.tagName.toLowerCase() !== "h1").map(headingText);

  const alerts = Array.from(doc.querySelectorAll("[role='alert'],[aria-live='assertive']"))
    .filter(sees)
    .map((a) => (a.textContent ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean);

  // A loading skeleton says nothing was done yet, and "Step 2 of 3" inside a form is the form's own progress.
  const statuses = Array.from(doc.querySelectorAll("[role='status'],output,[aria-live='polite']"))
    .filter((s) => sees(s) && !s.closest("[aria-busy='true']") && (s.getAttribute("role") === "status" || !s.closest("form,[role='form']")))
    .map(headingText)
    .filter(Boolean);

  const landmarks = Array.from(doc.querySelectorAll("main,nav,header,footer,aside,form,dialog,[role]"))
    .map((el) => landmarkLabel(el, doc))
    .filter((x): x is string => Boolean(x));

  const tables = Array.from(doc.querySelectorAll("table"))
    .filter(sees)
    .map((t) => {
      const headers = Array.from(t.querySelectorAll("thead th, thead td")).map(headingText).filter(Boolean);
      const rows = t.querySelectorAll("tbody tr").length;
      const caption = t.querySelector("caption");
      const labelled = t.getAttribute("aria-label") ?? (caption ? headingText(caption) : "");
      let name = labelled;
      if (!name) {
        // Nearest preceding heading.
        let n: Element | null = t;
        while (n && !name) {
          let sib = n.previousElementSibling;
          while (sib && !name) {
            if (/^h[1-6]$/i.test(sib.tagName)) name = headingText(sib);
            else {
              const h = sib.querySelector("h1,h2,h3,h4");
              if (h) name = headingText(h);
            }
            sib = sib.previousElementSibling;
          }
          n = n.parentElement;
        }
      }
      return { name: name || heading || "Table", headers, rows };
    });

  const definitions: { label: string; value: string }[] = [];
  for (const dl of Array.from(doc.querySelectorAll("dl")).filter(sees)) {
    const dts = Array.from(dl.querySelectorAll("dt"));
    for (const dt of dts) {
      let dd = dt.nextElementSibling;
      while (dd && dd.tagName.toLowerCase() !== "dd") dd = dd.nextElementSibling;
      const label = headingText(dt);
      const value = dd ? headingText(dd) : "";
      if (label) definitions.push({ label, value });
    }
  }

  const fields = models.filter((m) => FIELD_ROLES.has(m.role));
  const elementsOf = (list: SemanticElement[]) => list.map((m) => elements.get(m.key)!);
  const choices = models.filter((m) => m.pressed !== undefined || (m.role === "tab" && !m.panel));
  const menus = models.filter((m) => m.popup || m.role === "menuitem" || m.role === "option");
  const under = standing(doc, sees, elementsOf(fields), elementsOf(choices), elementsOf(menus));
  for (const m of models) m.under = under(above.get(m)!);
  const actions = models.filter((m) => ["button", "link", "menuitem", "tab"].includes(m.role));

  const route = generalizeRoute(url);
  const fpParts = [
    route,
    dialogTitles.join("|"),
    secondaryHeadings.join("|"),
    fields.map((f) => f.key).sort().join(","),
    actions
      .filter((a) => a.role !== "link" || !a.href || generalizeRoute(a.href) === a.href)
      .map((a) => a.key)
      .sort()
      .join(","),
  ];

  const page: PageModel = {
    url,
    title: (doc.title || "").trim(),
    heading,
    headings: headingEls.map(headingText),
    landmarks: Array.from(new Set(landmarks)),
    elements: models,
    fields,
    actions,
    alerts,
    statuses,
    dialogs: dialogTitles,
    tables,
    definitions,
    ...(!behind && covers.length ? { behind: coveredPart(doc, url) } : {}),
    fingerprint: hashString(fpParts.join("||")),
    capturedAt: Date.now(),
  };
  return { page, elements };
}

function coveredPart(doc: Document, url: string): PageModel["behind"] {
  const { fields, definitions } = snapshotDocument(doc, url, true).page;
  return { fields, definitions };
}

/** Normalized display name of a page state: route pattern + secondary headings. */
export function describeState(page: PageModel): string {
  const route = generalizeRoute(page.url);
  const dialog = page.dialogs.length ? ` [${page.dialogs.join(", ")}]` : "";
  return `${page.heading || route}${dialog}`;
}

export function pageStateLabel(page: PageModel): string {
  const stepHeading = page.fields.length ? page.fields[0].path.find((p) => /step \d/i.test(p)) : undefined;
  const base = page.heading || normalizeText(generalizeRoute(page.url));
  const parts = [base];
  if (stepHeading) parts.push(stepHeading);
  if (page.dialogs.length) parts.push(page.dialogs.join(", "));
  return parts.join(" · ");
}
