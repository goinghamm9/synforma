import type { DiscoveredState } from "../engine/explorer";
import type { SemanticElement } from "../types";

/**
 * Positions: what the mapping table compares. Two states with one route show one form, and the rows of a repeated
 * field are one field, so members that name "Quantity" and "Quantity (line 2)" have said the same thing.
 */

const ROW_MARKER = /\s*\((?:line|row|item)\s+(\d+)\)\s*$/i;

function rowOf(name: string): { base: string; row: number | null } {
  const marker = ROW_MARKER.exec(name);
  const base = marker ? name.slice(0, marker.index).trim() : name.trim();
  // A name that is nothing but a marker has no field to share.
  return marker && base ? { base, row: Number(marker[1]) } : { base: name.trim(), row: null };
}

/** The field whose key stands for all rows of `field`: the one without a marker, or the lowest number. An unmarked field is its own. */
function representative(field: SemanticElement, fields: SemanticElement[]): SemanticElement {
  const { base, row } = rowOf(field.name);
  if (row === null) return field;
  let best = { field, row };
  for (const other of fields) {
    const o = rowOf(other.name);
    if (o.base !== base) continue;
    if (o.row === null) return other;
    if (o.row < best.row) best = { field: other, row: o.row };
  }
  return best.field;
}

export function positionOf(state: DiscoveredState, field: SemanticElement): string {
  return `${state.route}::${representative(field, state.page.fields).key}`;
}

/** Words for a person: "Quantity on Step 2 · Items". A position no state shows is given back as it is. */
export function positionLabel(position: string, states: DiscoveredState[]): string {
  for (const s of states) {
    const field = s.page.fields.find((f) => `${s.route}::${f.key}` === position);
    if (field) return `${rowOf(field.name).base} on ${s.label}`;
  }
  return position;
}

export interface Position {
  id: string;
  /** The field that stands for the position. */
  field: SemanticElement;
  /** Every field shown at it, in the order of the states. */
  fields: SemanticElement[];
}

/**
 * All positions of an application. The rows of a field can be spread over the states of one route (one state shows line
 * 1, a later one line 2), so each route's fields are put together before they are compared.
 */
export class Positions {
  readonly all: Position[];
  private readonly byField = new Map<string, Position>();

  constructor(states: DiscoveredState[]) {
    const routes = new Map<string, Map<string, SemanticElement>>();
    for (const s of states) {
      const fields = routes.get(s.route) ?? new Map<string, SemanticElement>();
      for (const f of s.page.fields) if (!fields.has(f.key)) fields.set(f.key, f);
      routes.set(s.route, fields);
    }
    const byId = new Map<string, Position>();
    for (const [route, byKey] of routes) {
      const fields = [...byKey.values()];
      for (const f of fields) {
        const stands = representative(f, fields);
        const id = `${route}::${stands.key}`;
        const position = byId.get(id) ?? { id, field: stands, fields: [] };
        position.fields.push(f);
        byId.set(id, position);
        this.byField.set(`${route}::${f.key}`, position);
      }
    }
    this.all = [...byId.values()];
  }

  at(route: string | undefined, fieldKey: string | undefined): Position | undefined {
    return this.byField.get(`${route}::${fieldKey}`);
  }

  get(id: string): Position | undefined {
    return this.all.find((p) => p.id === id);
  }
}
