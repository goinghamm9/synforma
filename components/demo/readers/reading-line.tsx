"use client";
import * as React from "react";
import { ArrowRight, Users } from "lucide-react";
import type { Program } from "@/lib/synforma/types";
import { readingLine } from "./words";

/** One line about the readers of a plan, and the way to what is open. Nothing for a plan of one planner. */
export function ReadingLine({ program, onOpen }: { program: Program | null; onOpen: () => void }) {
  const reading = React.useMemo(() => (program ? readingLine(program) : null), [program]);
  if (!reading) return null;
  return (
    <div role="status" className="flex items-start gap-1.5 text-xs leading-relaxed text-graphite" data-testid="reading-line" data-open={reading.open}>
      <Users className="mt-[3px] h-3 w-3 shrink-0 text-slate" aria-hidden="true" />
      <span className="min-w-0">
        {reading.open ? (
          <button type="button" onClick={onOpen} className="inline-flex items-center gap-1 rounded text-left text-ink underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink/40" data-testid="reading-line-open">
            {reading.text}
            <ArrowRight className="h-3 w-3" aria-hidden="true" />
          </button>
        ) : (
          <span>{reading.text}</span>
        )}
        {reading.counts ? <span className="block text-slate">{reading.counts}</span> : null}
      </span>
    </div>
  );
}
