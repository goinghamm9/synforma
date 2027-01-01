import type { DiscoveredState } from "../engine/explorer";
import { similarity, tokenize } from "../interaction/text";
import type { Requirement } from "../types";

/** From here on the rules take an accepted value for the name of a box (`requirementFieldScore`). */
const NAMES_A_BOX = 0.8;

/**
 * Requirements that the rules plan exactly as they plan these, without the accepted and rejected values and the keywords
 * that decide nothing. A mapping job plans up to thirty times, and each plan compares every such value with every option
 * of the form. But the rules only ask whether a field offers one at all, so one for each list of options is enough. A
 * keyword counts when a field's name or description has it, or what the field stands under: a judgment requirement is
 * looked for there too, and by a name without the word "name" (`judgmentAnsweredBy`). Of the values and keywords themselves a plan holds nothing.
 */
export function leanFor(states: DiscoveredState[]): (requirements: Requirement[]) => Requirement[] {
  const fields = states.flatMap((s) => s.page.fields);
  const lists = [...new Map(fields.filter((f) => f.options?.length).map((f) => [JSON.stringify(f.options), f.options!])).values()].map((list) => list.map((o) => o.toLowerCase()));
  const boxes = [...new Set(fields.filter((f) => f.role === "checkbox").flatMap((f) => [f.name, f.name.replace(/\bname\b/gi, " ").trim()]))];
  const fieldWords = new Set(fields.flatMap((f) => tokenize([f.name, f.description ?? "", f.group ?? "", f.region ?? ""].join(" "))));
  const needed = (values: string[] | undefined, named: boolean): string[] | undefined => {
    if (!values?.length) return values;
    const byText = new Map(values.map((v) => [v.toLowerCase(), v]));
    const offered = lists.flatMap((list) => list.find((o) => byText.has(o)) ?? []).map((o) => byText.get(o)!);
    const naming = named ? boxes.flatMap((name) => values.find((v) => similarity(v, name) > NAMES_A_BOX) ?? []) : [];
    return [...new Set([...offered, ...naming])];
  };
  return (requirements) =>
    requirements.map((r) => {
      const { expectation: e } = r;
      const keywords = r.keywords.filter((k) => fieldWords.has(k));
      if (!e?.acceptedValues?.length && !e?.rejectedValues?.length) return { ...r, keywords };
      return { ...r, keywords, expectation: { ...e, acceptedValues: needed(e.acceptedValues, true), rejectedValues: needed(e.rejectedValues, false) } };
    });
}
