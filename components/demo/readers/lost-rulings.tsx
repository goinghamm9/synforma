"use client";
import * as React from "react";
import { afterEdit, type AfterEdit } from "@/lib/synforma/engine/disputes";
import type { Program } from "@/lib/synforma/types";
import { Note } from "../bits";
import { some, when } from "./words";

/** What ends, each by name. The objective page shows it for another wording, and the plan's page for reading the same one anew. */
export function Losses({ lost: { rulings, flags, list } }: Pick<AfterEdit, "lost">) {
  return (
    <ul className="list-disc space-y-0.5 pl-4 [overflow-wrap:anywhere]">
      {list ? <li>The list you accepted on {when(list.at)}, as {list.reader} read the objective: {some(list.requirements.length, "requirement")}</li> : null}
      {rulings.map((r, i) => (
        <li key={`r${i}`}>{r.itemId === "destination" ? "Your ruling on which form the objective is about" : r.answer === null ? `“${r.about}”: that you do this yourself` : `“${r.about}”: your ruling${r.label ? ` for “${r.label}”` : ""}`}</li>
      ))}
      {flags.map((f, i) => (
        <li key={`f${i}`}>“{f.text}”: that {f.by.join(", ") || "a reader"} called it a judgment</li>
      ))}
    </ul>
  );
}

export const losesAnything = ({ rulings, flags, list }: AfterEdit["lost"]): boolean => rulings.length + flags.length > 0 || list !== undefined;

/** Says before an edited objective is planned what the new wording ends. Nothing while the words are those of the plan, or nothing would be lost. */
export function LostRulings({ program, text }: { program: Program | null; text: string }) {
  const lost = React.useMemo(() => (program ? afterEdit(program, text).lost : null), [program, text]);
  return (
    <div role="status" data-testid="lost-rulings" data-lost={lost ? lost.rulings.length + lost.flags.length + (lost.list ? 1 : 0) : 0}>
      {lost && losesAnything(lost) ? (
        <Note tone="amber">
          Planning with this wording ends what belongs to words that are gone:
          <Losses lost={lost} />
        </Note>
      ) : null}
    </div>
  );
}
