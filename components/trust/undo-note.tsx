import type { UndoScope } from "@/lib/synforma/engine/ledger";

/** What Undo will and will not do for a run, shown next to the control. Renders nothing when there is nothing to say. */
export function UndoNote({ scope }: { scope: UndoScope }) {
  const n = scope.restorable.length;
  const names = Array.from(new Set(scope.consequential.map((e) => `“${e.action.targetName ?? e.action.label}”`)));
  if (!n && !names.length) return null;
  const values = `${n} value${n === 1 ? "" : "s"}`;
  return (
    <p className="text-[11px] leading-relaxed text-slate" data-testid="undo-note" data-restorable={n} data-consequential={names.length}>
      {names.length ? (
        <>
          {names.join(", ")} {names.length === 1 ? "was" : "were"} carried out and cannot be undone here: a submitted record stays in the application.{" "}
          {n ? `Undo restores only the ${values} filled after that, while the form is still open.` : "The values filled before that cannot be restored either."}
        </>
      ) : (
        `Undo puts back the ${values} filled in this run, while the form is still open.`
      )}
    </p>
  );
}
