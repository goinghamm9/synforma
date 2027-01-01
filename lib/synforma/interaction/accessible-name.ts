/**
 * A pragmatic accessible-name computation. It follows the spirit of the
 * WAI-ARIA accname algorithm without attempting to be exhaustive: it covers
 * what real enterprise web applications expose.
 */

const collapse = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

function textOf(el: Element | null): string {
  if (!el) return "";
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll("[aria-hidden='true'], script, style, svg").forEach((n) => n.remove());
  return collapse(clone.textContent);
}

function labelledBy(el: Element, doc: Document): string {
  const ids = el.getAttribute("aria-labelledby");
  if (!ids) return "";
  return collapse(
    ids
      .split(/\s+/)
      .map((id) => textOf(doc.getElementById(id)))
      .filter(Boolean)
      .join(" "),
  );
}

function describedBy(el: Element, doc: Document): string {
  const ids = el.getAttribute("aria-describedby");
  if (!ids) return "";
  return collapse(
    ids
      .split(/\s+/)
      .map((id) => textOf(doc.getElementById(id)))
      .filter(Boolean)
      .join(" "),
  );
}

export function isFormControl(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return tag === "input" || tag === "select" || tag === "textarea";
}

/** Elements a `<label for>` may name (HTML "labelable" elements): a Radix switch is a <button role="switch"> with an id. */
const LABELABLE = new Set(["button", "input", "meter", "output", "progress", "select", "textarea"]);

export function accessibleName(el: Element, doc: Document): string {
  const byLabelledBy = labelledBy(el, doc);
  if (byLabelledBy) return byLabelledBy;
  const ariaLabel = collapse(el.getAttribute("aria-label"));
  if (ariaLabel) return ariaLabel;

  // Host-language label association comes before name from content: <label for> names buttons and switches too.
  if (el.id && LABELABLE.has(el.tagName.toLowerCase()) && !isFormControl(el)) {
    const label = doc.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    const t = textOf(label);
    if (t) return t;
  }

  if (isFormControl(el)) {
    const input = el as HTMLInputElement;
    if (input.id) {
      const label = doc.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      const t = textOf(label);
      if (t) return t;
    }
    const wrapping = el.closest("label");
    if (wrapping) {
      const clone = wrapping.cloneNode(true) as Element;
      clone.querySelectorAll("input, select, textarea").forEach((n) => n.remove());
      const t = collapse(clone.textContent);
      if (t) return t;
    }
    const type = (el.getAttribute("type") ?? "").toLowerCase();
    if ((type === "submit" || type === "button") && input.value) return collapse(input.value);
    const placeholder = collapse(el.getAttribute("placeholder"));
    if (placeholder) return placeholder;
    const title = collapse(el.getAttribute("title"));
    if (title) return title;
    return "";
  }

  const text = textOf(el);
  if (text) return text;
  const img = el.querySelector("img[alt]");
  if (img) return collapse(img.getAttribute("alt"));
  const title = collapse(el.getAttribute("title"));
  if (title) return title;
  return "";
}

/** The help text of a control, with its title where that is not its name: a select with a label can say in its title what it is for. */
export function accessibleDescription(el: Element, doc: Document): string {
  const help = helpText(el, doc);
  const title = isFormControl(el) ? collapse(el.getAttribute("title")) : "";
  return title && title !== help && title !== accessibleName(el, doc) ? [help, title].filter(Boolean).join(" · ") : help;
}

function helpText(el: Element, doc: Document): string {
  const d = describedBy(el, doc);
  if (d) return d;
  // Help text rendered as a sibling small/p element right after the control.
  const parent = el.parentElement;
  if (parent) {
    const next = el.nextElementSibling;
    if (next && /^(p|small|span|div)$/i.test(next.tagName) && next.getAttribute("role") !== "alert") {
      const t = textOf(next);
      if (t && t.length < 120) return t;
    }
  }
  return "";
}

/** The names of every group a control stands in, from the innermost out: a fieldset's legend or a labelled group. One without a name is passed over. */
export function groupNames(el: Element, doc: Document): string[] {
  const names: string[] = [];
  const groups = "fieldset, [role='group'], [role='radiogroup']";
  for (let group = el.closest(groups); group; group = group.parentElement?.closest(groups) ?? null) {
    const legend = Array.from(group.querySelectorAll("legend")).find((l) => l.closest(groups) === group);
    const name = textOf(legend ?? null) || labelledBy(group, doc) || collapse(group.getAttribute("aria-label"));
    if (name) names.push(name);
  }
  return names;
}

const wordsIn = (s: string) => s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/**
 * The text somebody sees on a control, when it has a word that the accessible name leaves out: a hidden label "Close" on
 * a button that reads "Close account". Parts that only assistive technology skips are seen like the rest.
 */
export function shownBeside(el: Element, name: string): string | undefined {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) parts.push(node.textContent ?? "");
    else if (node.nodeType === 1 && !/^(script|style|svg|template)$/i.test((node as Element).tagName)) node.childNodes.forEach(walk);
  };
  walk(el);
  const text = collapse(parts.join(" ") || (el.tagName.toLowerCase() === "input" ? (el as HTMLInputElement).value : ""));
  // "Ac" and "me" in two elements are one word of the name.
  const named = new Set(wordsIn(name)), seen = wordsIn(text);
  const inPieces = seen.length > 1 && wordsIn(name).join("").includes(seen.join(""));
  return seen.some((w) => !named.has(w)) && !inPieces ? text : undefined;
}

/** Group name for radios/checkboxes: the innermost group that has one. */
export const groupName = (el: Element, doc: Document): string => groupNames(el, doc)[0] ?? "";
