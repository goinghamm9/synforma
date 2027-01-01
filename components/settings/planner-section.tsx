"use client";
import { useEffect, useState } from "react";
import { Badge, Button, Skeleton } from "@/components/ui";
import { useDecider } from "@/components/decisions/use-decider";
import { plannerLabel, readersNow, resolvePlannerKind } from "@/lib/synforma/planner";
import { DEFAULT_ENSEMBLE_BUDGET as LIMIT } from "@/lib/synforma/ensemble";
import { askedFor, modelName, participantsOf, READER_JOBS } from "@/lib/synforma/models/participants";
import { PlannerStatusSchema, type PlannerStatus } from "@/lib/synforma/planner/protocol";
import { useSynforma } from "@/lib/synforma/store";
import type { SynformaSettings } from "@/lib/synforma/types";
import { cn } from "@/lib/utils";
import { ModelMatrix } from "./model-matrix";
import { FieldRow, SettingsSection, StatusLine } from "./section";

type Preference = SynformaSettings["plannerPreference"];

const OPTIONS: { value: Preference; label: string; hint: string }[] = [
  { value: "auto", label: "Automatic", hint: "Use the language model the server has for each job (table above); otherwise the heuristic planner." },
  { value: "heuristic", label: "Heuristic only", hint: "Deterministic and lexical. Runs without any key and behaves the same every time." },
  { value: "llm", label: "Language model", hint: "Requires ANTHROPIC_API_KEY (Claude), OPENAI_API_KEY (OpenAI), GEMINI_API_KEY (Gemini) or XAI_API_KEY (Grok) on the server, or an endpoint named in MODEL_ENDPOINTS. Falls back to the heuristic planner, with a warning here, when there is none." },
  {
    value: "ensemble",
    label: "Several readers",
    hint: "Several readers plan side by side, and where they disagree you rule. It costs one call for each planning model that is asked and each of two jobs, ten at most, and the questions of the decision model, when there is one, besides. Readers of a plan, above, says who is asked and what each is sent.",
  },
];
/** What Automatic does on a server that names models as readers. */
const AUTO_WITH_READERS = "Use several readers for planning, because the server names models for that (listed above), and the language model the server has for each other job; otherwise the heuristic planner.";

const number = new Intl.NumberFormat("en-US");
const seconds = (ms: number) => Math.round(ms / 1000);

/** The models that plan side by side, what each is sent, and how much one plan may use. `decider` is the decision model's name when it can be asked, null when there is none, and undefined while that is not known. */
export function Readers({ status, decider }: { status: PlannerStatus; decider: string | null | undefined }) {
  const named = participantsOf(status);
  const asked = new Set(READER_JOBS.flatMap((job) => askedFor(status, job).map((m) => m.id)));
  return (
    <FieldRow label="Readers of a plan" hint="The models PLANNER_ENSEMBLE names on the server, and the decision model when there is one. Nothing here can change the list.">
      <div data-testid="settings-readers">
        {named.length ? (
          <>
            <ul className="space-y-1 text-sm text-graphite" aria-label="Models that read for a plan">
              {named.map((m) => (
                <li key={m.id} className="[overflow-wrap:anywhere]" data-testid="settings-reader">
                  <span className="mono-data text-[13px] text-ink">{modelName(m)}</span>
                  {asked.has(m.id) ? null : <span className="text-slate"> · not asked: {named.indexOf(m) >= LIMIT.maxMembers ? `a plan asks the first ${LIMIT.maxMembers}` : "the server leaves both jobs to the rules"}</span>}
                </li>
              ))}
            </ul>
            <p className="mt-2 text-[13px] leading-relaxed text-slate">When several readers plan, each model that is asked gets the objective and the names, labels, options and routes of the discovered screens.</p>
          </>
        ) : (
          <p className="text-sm text-graphite">The server names no planning model. Under Several readers the rules then read in three ways{decider ? ", and the decision model reads too." : decider === null ? ", and nothing is sent to a model for planning." : "."}</p>
        )}
        {decider ? (
          <p className="mt-2 text-[13px] leading-relaxed text-slate [overflow-wrap:anywhere]" data-testid="settings-reader-decision">
            <span className="text-ink">{decider}</span>, the decision model, is one of the readers. It gets the objective, its requirements, and the names and options of the fields it is asked about. Under Decisions it can be switched off.
          </p>
        ) : null}
        <p className="mt-2 text-[13px] leading-relaxed text-slate" data-testid="settings-reader-budget">
          A plan may use {LIMIT.maxMembers} models, {LIMIT.maxCalls} calls, {number.format(LIMIT.maxTokens)} tokens and {seconds(LIMIT.maxWallClockMs)} s of waiting. {decider ? "The questions to the decision model are not counted in this. " : ""}Each model that is asked does each of the two jobs once and alone. Where the rules find no list in the objective, each model’s list is shown to you, and the one you accept goes to every reader for the second job.
        </p>
      </div>
    </FieldRow>
  );
}

type Fetch = { state: "loading" } | { state: "ok"; status: PlannerStatus } | { state: "error"; message: string };

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export function PlannerSection() {
  const preference = useSynforma((s) => s.settings.plannerPreference);
  const setSettings = useSynforma((s) => s.setSettings);
  const [fetch_, setFetch] = useState<Fetch>({ state: "loading" });
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${BASE}/api/planner/status`, { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = PlannerStatusSchema.safeParse(await res.json());
        if (!parsed.success) throw new Error("unexpected response shape");
        setFetch({ state: "ok", status: parsed.data });
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setFetch({ state: "error", message: e instanceof Error ? e.message : String(e) });
      });
    return () => controller.abort();
  }, [reloads]);

  const status: PlannerStatus | null = fetch_.state === "ok" ? fetch_.status : null;
  /** Some job is done by something else than the overall model. */
  const ownRoutes = preference !== "heuristic" && Object.values(status?.jobs ?? {}).some((job) => job && (job.provider !== status?.provider || job.model !== status?.model));
  const effective = status ? resolvePlannerKind(preference, status) : null;
  const { decider, label: deciderLabel, status: decisionStatus } = useDecider();

  return (
    <SettingsSection
      id="planner"
      eyebrow="Planner"
      title="Reasoning"
      lede="The planner reads an objective into requirements, matches them to discovered fields, names barriers and phrases assistance. Structure, actions, scoring and citations never come from a language model."
    >
      <FieldRow label="Server status" hint="Read from /api/planner/status. The key, if any, stays on the server.">
        {fetch_.state === "loading" ? (
          <div className="space-y-2">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-4 w-72" />
          </div>
        ) : fetch_.state === "error" ? (
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="signal">Unreachable</Badge>
              <span className="text-sm text-graphite">Could not read the planner status ({fetch_.message}).</span>
            </div>
            <Button variant="outline" size="sm" className="mt-3" onClick={() => setReloads((n) => n + 1)}>
              Retry
            </Button>
          </div>
        ) : status?.configured ? (
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="verdant">Configured</Badge>
              <span className="min-w-0 text-sm text-graphite [overflow-wrap:anywhere]">
                {status.provider}
                {status.model ? (
                  <>
                    {" "}
                    · <span className="mono-data">{status.model}</span>
                  </>
                ) : (
                  " · its model is named once it has answered"
                )}
              </span>
            </div>
            <StatusLine>Requests are validated against fixed schemas, retried once with a corrective instruction, and otherwise replaced by the heuristic result.</StatusLine>
          </div>
        ) : (
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="muted">Heuristic planner</Badge>
              <span className="text-sm text-graphite">
                Set <code className="mono-data text-[12px]">ANTHROPIC_API_KEY</code> (Claude), <code className="mono-data text-[12px]">OPENAI_API_KEY</code> (OpenAI), <code className="mono-data text-[12px]">GEMINI_API_KEY</code> (Gemini) or{" "}
                <code className="mono-data text-[12px]">XAI_API_KEY</code> (Grok), or name an open-weight model server in <code className="mono-data text-[12px]">MODEL_ENDPOINTS</code>, to enable the language-model planner.
              </span>
            </div>
            <StatusLine>
              Optional: <code className="mono-data text-[12px]">ANTHROPIC_MODEL</code>, <code className="mono-data text-[12px]">OPENAI_MODEL</code>, <code className="mono-data text-[12px]">GEMINI_MODEL</code> and <code className="mono-data text-[12px]">XAI_MODEL</code> select the model (defaults claude-opus-5-6, gpt-5-mini, gemini-2.5-flash and grok-4-fast-non-reasoning);{" "}
              <code className="mono-data text-[12px]">PLANNER_PROVIDER</code> pins the default when several are configured. An endpoint is described by <code className="mono-data text-[12px]">MODEL_ENDPOINT_&lt;NAME&gt;_BASE_URL</code> and{" "}
              <code className="mono-data text-[12px]">MODEL_ENDPOINT_&lt;NAME&gt;_MODEL</code>, and the <code className="mono-data text-[12px]">PLANNER_ROUTE_</code> variables give one job its own model. Restart the server after changing the environment.
            </StatusLine>
          </div>
        )}
      </FieldRow>

      {status ? <ModelMatrix status={status} preference={preference} /> : null}
      {status ? <Readers status={status} decider={decisionStatus ? (decider ? (deciderLabel ?? decider.name) : null) : undefined} /> : null}

      <FieldRow label="Preference" hint="Which planner Synforma should use for new programs and new interventions.">
        <fieldset>
          <legend className="sr-only">Planner preference</legend>
          <div className="divide-y divide-line rounded-lg border border-line bg-surface">
            {OPTIONS.map((o) => {
              const checked = preference === o.value;
              return (
                <label key={o.value} className={cn("flex cursor-pointer items-start gap-3 p-3.5 transition-colors hover:bg-surface-2", checked && "bg-surface-2/70")}>
                  <input
                    type="radio"
                    name="plannerPreference"
                    value={o.value}
                    checked={checked}
                    onChange={() => setSettings({ plannerPreference: o.value })}
                    className="mt-0.5 h-4 w-4 accent-ink"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-ink">{o.label}</span>
                    <span className="mt-0.5 block text-[13px] leading-relaxed text-slate">{o.value === "auto" && status && resolvePlannerKind("auto", status) === "ensemble" ? AUTO_WITH_READERS : o.hint}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        {effective ? (
          <StatusLine tone={preference === "llm" && effective === "heuristic" ? "amber" : "muted"}>
            Effective planner right now: <span className="font-medium text-ink [overflow-wrap:anywhere]">{plannerLabel(effective, status, readersNow(status, decider !== null))}</span>
            {preference === "llm" && effective === "heuristic" ? " — a language model was requested but the server has none." : ownRoutes ? "; the table above shows the jobs that differ." : "."}
          </StatusLine>
        ) : null}
      </FieldRow>
    </SettingsSection>
  );
}
