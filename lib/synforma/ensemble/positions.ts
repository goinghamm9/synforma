import type { DiscoveredState } from "../engine/explorer";
import { normalizeText } from "../interaction/text";
import type { SemanticElement } from "../types";

/**
 * Positions: what the table compares instead of field keys. The same key on two states of one route is one position,
 * and so are the rows of one field ("Quantity", "Quantity (line 2)").
 */

const ROW_MARKER_RE = /\s*\((?:line|row|item)\s*(\d+)\)\s*$/i;

function withoutMarker(name: string): string {
  return name.replace(ROW_MARKER_RE, "").trim();
}

interface Place {
  state: DiscoveredState;
  field: SemanticElement;
}

export class Positions {
  /** route → field key → the key whose position it shares. */
  private readonly keys = new Map<string, Map<string, string>>();
  private readonly places = new Map<string, Place[]>();

  constructor(states: DiscoveredState[]) {
    const routes = new Map<string, Map<string, SemanticElement[]>>();
    for (const s of states) {
      const byName = routes.get(s.route) ?? new Map<string, SemanticElement[]>();
      routes.set(s.route, byName);
      for (const f of s.page.fields) {
        const name = normalizeText(withoutMarker(f.name));
        if (name) byName.set(name, [...(byName.get(name) ?? []), f]);
      }
    }
    for (const [route, byName] of routes) {
      const shared = new Map<string, string>();
      for (const fields of byName.values()) {
        const rows = fields.flatMap((field) => {
          const marker = ROW_MARKER_RE.exec(field.name);
          return marker ? [{ field, row: Number(marker[1]) }] : [];
        });
        if (!rows.length) continue;
        const head = fields.find((f) => !ROW_MARKER_RE.test(f.name)) ?? rows.reduce((a, b) => (b.row < a.row ? b : a)).field;
        // Only fields with a marker are rows. Two unmarked fields of one name in two sections stay two positions.
        for (const { field } of rows) shared.set(field.key, head.key);
      }
      this.keys.set(route, shared);
    }
    for (const state of states) {
      for (const field of state.page.fields) {
        const position = this.of(state.route, field.key);
        const places = this.places.get(position) ?? [];
        // The field that gives the position its key comes first: its name is the one shown and used as a hint.
        if (`${state.route}::${field.key}` === position && places.length && this.raw(places[0]) !== position) places.unshift({ state, field });
        else places.push({ state, field });
        this.places.set(position, places);
      }
    }
  }

  private raw({ state, field }: Place): string {
    return `${state.route}::${field.key}`;
  }

  of(route: string, key: string): string {
    return `${route}::${this.keys.get(route)?.get(key) ?? key}`;
  }

  /** Every state and field at a position, the one it is named after first. */
  at(position: string): readonly Place[] {
    return this.places.get(position) ?? [];
  }

  all(): Iterable<[string, readonly Place[]]> {
    return this.places;
  }

  label(position: string): string {
    const place = this.at(position)[0];
    return place ? `${withoutMarker(place.field.name)} on ${place.state.label}` : position;
  }
}

/** `<route>::<key>`, with the rows of one field on this state sharing one key. */
export function positionOf(state: DiscoveredState, field: SemanticElement): string {
  return new Positions([state]).of(state.route, field.key);
}

/** The words for a person: "Quantity on New requisition". A position no state has is returned as it is. */
export function positionLabel(position: string, states: DiscoveredState[]): string {
  return new Positions(states).label(position);
}
