import type { UndoScope } from "@/lib/synforma/engine/ledger";
import type { LedgerEntry } from "@/lib/synforma/types";

const namesOf = (entries: LedgerEntry[]) => Array.from(new Set(entries.map((e) => `“${e.action.liveName ?? e.action.targetName ?? e.action.label}”`)));

/** What Undo will and will not do for a run, shown next to the control. Renders nothing when there is nothing to say. */
export function UndoNote({ scope }: { scope: UndoScope }) {
  const n = scope.restorable.length;
  const done = namesOf(scope.consequential);
  const kept = namesOf(scope.keptOpen);
  if (!n && !done.length && !kept.length && !scope.left) return null;
  const values = (k: number) => `${k} value${k === 1 ? "" : "s"}`;
  const were = (names: string[]) => `${names.join(", ")} ${names.length === 1 ? "was" : "were"} activated`;
  const said: string[] = [];
  if (done.length) said.push(`${were(done)}; anything ${done.length === 1 ? "it" : "they"} saved stays in the application and cannot be undone here.`);
  if (kept.length) said.push(`${were(kept)}, and the application answered with a message and kept the form open; anything ${kept.length === 1 ? "it" : "they"} saved stays in the application.`);
  if (n) said.push(done.length ? `Undo restores only the ${values(n)} filled after that, while the form is still open.` : `Undo puts back the ${values(n)} filled in this run, while the form is still open.`);
  else if (scope.left) said.push(`The form this run filled is no longer open, so the ${values(scope.left)} in it cannot be put back.`);
  else if (done.length) said.push("Undo does not put back the values filled before that.");
  return (
    <p className="text-[11px] leading-relaxed text-slate" data-testid="undo-note" data-restorable={n} data-consequential={done.length} data-kept-open={kept.length}>
      {said.join(" ")}
    </p>
  );
}
