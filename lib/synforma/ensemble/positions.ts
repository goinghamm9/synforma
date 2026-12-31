import type { DiscoveredState } from "../engine/explorer";
import type { SemanticElement } from "../types";

/**
 * Positions: what the table compares when members name fields.
 *
 * A position is `<route>::<key>`. Two states with the same route show the same form, so the same key on both is one
 * position. Rows of one field are one position too: "Quantity" and "Quantity (line 2)" are the same question.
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
 * The field a field shares its position with. A row goes with the field without a marker, the one in its own region if
 * there are several, else with the lowest row. Fields without a marker are one field only when nothing tells them apart,
 * neither role nor region: "City" under Billing address and "City" under Shipping address are not rows of each other.
 */
function representative(field: SemanticElement, onRoute: { state: DiscoveredState; field: SemanticElement }[]) {
  const own = readName(field.name);
  const same = onRoute.map((x) => ({ ...x, ...readName(x.field.name) })).filter((x) => x.base === own.base);
  const inRegion = same.find((x) => x.row === null && x.field.region === field.region);
  if (own.row === null) return same.find((x) => x.row === null && x.field.region === field.region && x.field.role === field.role);
  const lowest = same.filter((x) => x.row !== null).sort((a, b) => a.row! - b.row!)[0];
  return inRegion ?? same.find((x) => x.row === null) ?? lowest;
}

/** Every position of a set of states, looked up by route and key. */
export class Positions {
  private readonly routes = new Map<string, Map<string, PlacedField & { actual: SemanticElement }>>();
  private readonly byPosition = new Map<string, PlacedField>();

  constructor(states: DiscoveredState[]) {
    const fields = new Map<string, { state: DiscoveredState; field: SemanticElement }[]>();
    for (const state of states) {
      const list = fields.get(state.route) ?? [];
      list.push(...state.page.fields.map((field) => ({ state, field })));
      fields.set(state.route, list);
    }
    for (const [route, onRoute] of fields) {
      // The same key again is the same position, so each key is looked at once.
      const seen = new Set<string>();
      const distinct = onRoute.filter(({ field }) => !seen.has(field.key) && seen.add(field.key));
      const byKey = new Map<string, PlacedField & { actual: SemanticElement }>();
      for (const { state, field } of distinct) {
        const rep = representative(field, distinct) ?? { state, field };
        const placed = { position: `${route}::${rep.field.key}`, state: rep.state, field: rep.field };
        byKey.set(field.key, { ...placed, actual: field });
        if (!this.byPosition.has(placed.position)) this.byPosition.set(placed.position, placed);
      }
      this.routes.set(route, byKey);
    }
  }

  /** The position of a key on a route, with the field that has that very key; undefined when there is none. */
  at(route: string | undefined, key: string | undefined): { position: string; field: SemanticElement } | undefined {
    const hit = route === undefined || key === undefined ? undefined : this.routes.get(route)?.get(key);
    return hit && { position: hit.position, field: hit.actual };
  }

  /** The state and the field that stand for a position. */
  get(position: string): PlacedField | undefined {
    return this.byPosition.get(position);
  }

  /** Every field with its position, in the order of the states. */
  all(): { position: string; field: SemanticElement }[] {
    return [...this.routes.values()].flatMap((byKey) => [...byKey.values()].map((x) => ({ position: x.position, field: x.actual })));
  }

  label(position: string): string {
    const hit = this.byPosition.get(position);
    return hit ? `${readName(hit.field.name).base} on ${hit.state.label}` : position;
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
