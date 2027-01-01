import type { DiscoveredState } from "../engine/explorer";
import type { SemanticElement } from "../types";

/**
 * Positions: what is compared when several readers name fields.
 *
 * A position is `<route>::<key>`. Two states with the same route show the same form, so the same key on both is one
 * position. Rows of one field in one region are one position too: "Quantity" and "Quantity (line 2)" are the same
 * question. A field can look different from one state to the next (its options load later), so a position knows the
 * field as each state shows it.
 */

const ROW_MARKER_RE = /\s*\((?:line|row|item)\s+(\d+)\)\s*$/i;

/** The name without a trailing row marker, and the row's number when it had one. */
function readName(name: string): { base: string; row: number | null } {
  const marker = ROW_MARKER_RE.exec(name);
  const base = marker ? name.slice(0, marker.index).trim() : name.trim();
  // A name that is nothing but a marker names no field to be a row of.
  return marker && base ? { base, row: Number(marker[1]) } : { base: name.trim(), row: null };
}

export interface PlacedField {
  position: string;
  state: DiscoveredState;
  /** The field that gives the position its key: the one without a marker, or the lowest row. */
  field: SemanticElement;
}

/**
 * The field a field shares its position with. A row goes with the field of its region that has no marker, else with the
 * lowest row there. A field without a marker is always one of its own: "City" under Billing address and "City" under
 * Shipping address are not rows of each other.
 */
function representative(field: SemanticElement, onRoute: { state: DiscoveredState; field: SemanticElement }[]) {
  const own = readName(field.name);
  if (own.row === null) return undefined;
  const rows = onRoute.map((x) => ({ ...x, ...readName(x.field.name) })).filter((x) => x.base === own.base && x.field.region === field.region);
  return rows.find((x) => x.row === null) ?? rows.sort((a, b) => a.row! - b.row!)[0];
}

/** A field as one state shows it. */
interface Shown {
  screenId: string;
  /** The label of the state. */
  on: string;
  /** The heading of the state's whole page. */
  heading: string;
  field: SemanticElement;
}

/** Every position of a set of states, looked up by route and key. */
export class Positions {
  private readonly routes = new Map<string, Map<string, { position: string; nth: number; shown: Shown[] }>>();
  private readonly byPosition = new Map<string, PlacedField>();
  private readonly fields = new Map<string, Shown[]>();
  /** Screen → key → the element, fields and all else, as each state of the screen shows it. */
  private readonly onScreen = new Map<string, Map<string, SemanticElement[]>>();
  /** Screen → key of a control → the keys of the fields it shows, in any state of the screen. */
  private readonly hidden = new Map<string, Map<string, Set<string>>>();
  private labels?: Map<string, string>;

  constructor(states: DiscoveredState[]) {
    const fields = new Map<string, { state: DiscoveredState; field: SemanticElement }[]>();
    for (const state of states) {
      const { page, screenNodeId } = state;
      const elements = this.onScreen.get(screenNodeId) ?? new Map<string, SemanticElement[]>();
      for (const e of new Set([...page.elements, ...page.actions, ...page.fields])) void (elements.get(e.key)?.push(e) ?? elements.set(e.key, [e]));
      this.onScreen.set(screenNodeId, elements);
      const hidden = this.hidden.get(screenNodeId) ?? new Map<string, Set<string>>();
      for (const [name, keys] of Object.entries(state.revealed)) {
        // Discovery knows the control by its name only.
        for (const e of [...page.actions, ...page.fields, ...page.elements].filter((x) => x.name === name)) hidden.set(e.key, new Set([...(hidden.get(e.key) ?? []), ...keys]));
      }
      this.hidden.set(screenNodeId, hidden);
      const list = fields.get(state.route) ?? [];
      list.push(...state.page.fields.map((field) => ({ state, field })));
      fields.set(state.route, list);
    }
    for (const [route, onRoute] of fields) {
      // The same key again is the same position, so each key is given one once.
      const seen = new Set<string>();
      const distinct = onRoute.filter(({ field }) => !seen.has(field.key) && seen.add(field.key));
      const byKey = new Map<string, { position: string; nth: number; shown: Shown[] }>();
      for (const { state, field } of distinct) {
        const rep = representative(field, distinct) ?? { state, field };
        const placed = { position: `${route}::${rep.field.key}`, state: rep.state, field: rep.field };
        byKey.set(field.key, { position: placed.position, nth: byKey.size, shown: [] });
        if (!this.byPosition.has(placed.position)) this.byPosition.set(placed.position, placed);
      }
      for (const { state, field } of onRoute) {
        const { position, shown } = byKey.get(field.key)!;
        const here = { screenId: state.screenNodeId, on: state.label, heading: state.page.heading, field };
        shown.push(here);
        this.fields.set(position, [...(this.fields.get(position) ?? []), here]);
      }
      this.routes.set(route, byKey);
    }
  }

  /**
   * The position of a key on a route, with the field that has that very key, as each state of the screen shows it (of any
   * screen, when none is named or none there has it) under which heading, and where it stands on the route; undefined when there is none.
   */
  at(route: string | undefined, key: string | undefined, screenId?: string): { position: string; nth: number; fields: SemanticElement[]; headings: string[] } | undefined {
    const hit = route === undefined || key === undefined ? undefined : this.routes.get(route)?.get(key);
    if (!hit) return undefined;
    const there = hit.shown.filter((x) => x.screenId === screenId);
    const shown = there.length ? there : hit.shown;
    return { position: hit.position, nth: hit.nth, fields: shown.map((x) => x.field), headings: shown.map((x) => x.heading) };
  }

  /** Words for the field itself: those of its position, or its own where it is another row or on another screen. */
  labelAt(route: string | undefined, key: string | undefined, screenId?: string): string {
    const hit = route === undefined || key === undefined ? undefined : this.routes.get(route)?.get(key);
    if (!hit) return `${route}::${key}`;
    const { state, field } = this.byPosition.get(hit.position)!;
    const own = hit.shown.find((x) => x.screenId === screenId);
    return !own || (field.key === key && state.screenNodeId === screenId) ? this.label(hit.position) : `${own.field.name} on ${own.on}`;
  }

  /** A control of a screen, field or not, as each state there shows it. */
  controls(screenId: string | undefined, key: string | undefined): SemanticElement[] {
    return (screenId !== undefined && key !== undefined && this.onScreen.get(screenId)?.get(key)) || [];
  }

  /** Whether a field of a screen shows only once this control of the screen is turned on or opened. */
  isBehind(screenId: string | undefined, control: string | undefined, field: string | undefined): boolean {
    return screenId !== undefined && control !== undefined && field !== undefined && Boolean(this.hidden.get(screenId)?.get(control)?.has(field));
  }

  /** The state and the field that stand for a position. */
  get(position: string): PlacedField | undefined {
    return this.byPosition.get(position);
  }

  /** All the fields of a position, as every state shows them, each with the heading of the page. */
  shownAt(position: string | undefined): readonly { field: SemanticElement; heading: string }[] {
    return (position !== undefined && this.fields.get(position)) || [];
  }

  /** Every position with its fields, rows and later states among them, in the order of the states. */
  all(): { position: string; fields: SemanticElement[] }[] {
    return [...this.fields].map(([position, shown]) => ({ position, fields: shown.map((x) => x.field) }));
  }

  /** Words for a person. No two positions of these states have the same. */
  label(position: string): string {
    return (this.labels ??= this.nameAll()).get(position) ?? position;
  }

  private nameAll(): Map<string, string> {
    const named = [...this.byPosition.values()].map(({ position, field, state }) => ({ position, name: readName(field.name).base, region: field.region?.trim(), on: state.label, route: state.route }));
    type Named = (typeof named)[number];
    const alike = new Map<string, Named[]>();
    for (const n of named) {
      const words = `${n.name} on ${n.on}`;
      alike.set(words, [...(alike.get(words) ?? []), n]);
    }
    // What can tell them apart, the plainest first. The region only when each has one: a bare name next to "City (Billing)" explains nothing.
    const byRegion = (n: Named) => `${n.name} (${n.region}) on ${n.on}`;
    const byRoute = (n: Named) => `${n.name} on ${n.on} (${n.route})`;
    const byBoth = (n: Named) => `${n.region ? byRegion(n) : `${n.name} on ${n.on}`} (${n.route})`;
    const labels = new Map<string, string>();
    for (const [words, group] of alike) {
      const ways = [() => words, ...(group.every((n) => n.region) ? [byRegion] : []), byRoute, byBoth];
      const apart = (way: (n: Named) => string) => new Set(group.map(way)).size;
      // The way that tells most of them apart, also when it cannot tell all: a region says more than a number.
      const way = ways.reduce((best, w) => (apart(w) > apart(best) ? w : best));
      for (const n of group) labels.set(n.position, way(n));
    }
    // Two fields that nothing tells apart are numbered, and so is one whose own name reads like another's label.
    const used = new Set<string>();
    for (const [position, words] of labels) {
      let label = words;
      for (let n = 2; used.has(label); n++) label = `${words} (${n})`;
      used.add(label);
      labels.set(position, label);
    }
    return labels;
  }
}

/** The position of a state's field. Inside the ensemble the rows of a route are looked for on all its states (Positions). */
export function positionOf(state: DiscoveredState, field: SemanticElement): string {
  return new Positions([state]).at(state.route, field.key)?.position ?? `${state.route}::${field.key}`;
}

/** Words for a person: "Quantity on New requisition". A position that no state has is given back as it is. */
export function positionLabel(position: string, states: DiscoveredState[]): string {
  return new Positions(states).label(position);
}
