import { LEFT, requirementNumber, submittedText } from "@/lib/synforma/engine/judgment";
import type { RunnerResult } from "@/lib/synforma/engine/runner";

/** A run that ended where only a person can go on: the fields, why each is open, and what the run did, read from its result. */
export function JudgmentStop({ result }: { result: RunnerResult }) {
  const left = result.leftForYou ?? [];
  if (!left.length) return null;
  return (
    <div role="status" className="rounded-md border border-amber/20 bg-amber-soft px-3 py-2.5 text-xs leading-relaxed text-graphite" data-testid="judgment-stop">
      <div className="text-sm font-medium text-ink">Left for you</div>
      <ul className="mt-1 space-y-0.5">
        {left.map((l, i) => (
          <li key={i} data-testid="judgment-left" data-field={l.name}>
            <span className="font-medium text-ink">{l.name}</span>: {l.why === LEFT ? `${l.plain ? "is yours to fill in, because no requirement says what goes in" : "needs your judgment"}, and you did not give Synforma a value` : l.why}
            {l.requirementIds.length ? ` (requirement ${l.requirementIds.map(requirementNumber).join(", ")})` : ""}
          </li>
        ))}
      </ul>
      <p className="mt-1.5" data-testid="judgment-stop-submitted">
        Synforma does not choose {left.length === 1 ? "this" : "these"}. {submittedText(result.consequential, result.said)}
      </p>
      <p className="mt-1">To finish, complete the form in the application and submit it yourself{left.some((l) => l.why === LEFT) && !result.consequential.length ? ", or run again and answer the question" : ""}.</p>
    </div>
  );
}
