"use client";
import * as React from "react";
import { rulingsAfterEdit, storedFlags } from "@/lib/synforma/engine/disputes";
import { HeuristicPlanner } from "@/lib/synforma/planner/heuristic";
import type { Program, StoredRuling } from "@/lib/synforma/types";
import { Note } from "../bits";
import { some } from "./words";

/** Says before an edited objective is planned which rulings the new wording ends. Nothing while the words are those of the plan, or nothing would be lost. */
export function LostRulings({ program, text }: { program: Program | null; text: string }) {
  const [lost, setLost] = React.useState<{ text: string; rulings: StoredRuling[] } | null>(null);
  const isEdited = program !== null && text !== program.objectiveText;
  React.useEffect(() => {
    if (!program || !isEdited) return;
    let isOver = false;
    const timer = window.setTimeout(async () => {
      const { requirements } = await new HeuristicPlanner().parseObjective({ objectiveText: text, appName: program.application.name });
      if (!isOver) setLost({ text, rulings: rulingsAfterEdit(program, text, requirements.map((r) => r.text)).lost });
    }, 200);
    return () => {
      isOver = true;
      window.clearTimeout(timer);
    };
  }, [program, text, isEdited]);
  const rulings = isEdited && lost?.text === text ? lost.rulings : [];
  const hasFlags = isEdited && storedFlags(program).some((f) => f.by.join() !== "the rules");
  return (
    <div role="status" data-testid="lost-rulings" data-lost={rulings.length}>
      {rulings.length || hasFlags ? (
        <Note tone="amber">
          {rulings.length ? (
            <>
              Planning with this wording ends {some(rulings.length, "ruling")} of yours, because the words it was about are gone: {rulings.map((r) => (r.itemId === "destination" ? "which form the objective is about" : `“${r.about}”`)).join("; ")}.{" "}
            </>
          ) : null}
          {hasFlags ? "What a model called a judgment in the old wording is asked anew." : null}
        </Note>
      ) : null}
    </div>
  );
}
