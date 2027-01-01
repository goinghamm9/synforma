"use client";
import { useEffect, useState } from "react";
import { Badge, Button, Input, Label, NativeSelect, Skeleton } from "@/components/ui";
import { withBase } from "@/lib/synforma/demo";
import { gateAction, type GateResult, type GateVerdict, type ProposedKind } from "@/lib/synforma/engine/gate";
import { ACTION_CLASS_LABEL } from "@/lib/synforma/engine/trust";
import type { ElementRole } from "@/lib/synforma/types";
import { FieldRow, SettingsSection, StatusLine } from "./section";

type Status = { state: "loading" } | { state: "ok"; configured: boolean } | { state: "error"; message: string };

/** The kinds these four fields describe in full. An address and a key are judged too, but only the endpoint takes them. */
const KINDS: { value: ProposedKind; label: string }[] = [
  { value: "click", label: "Click" },
  { value: "type", label: "Type" },
  { value: "select", label: "Select" },
  { value: "check", label: "Check" },
  { value: "expand", label: "Expand" },
  { value: "script", label: "Run a script" },
];

const ROLES: ElementRole[] = ["button", "link", "tab", "menuitem", "checkbox", "radio", "switch", "option", "textbox", "textarea", "combobox"];

const VERDICT: Record<GateVerdict, { label: string; variant: "default" | "amber" | "muted" | "signal" }> = {
  proceed: { label: "May proceed", variant: "default" },
  ask_person: { label: "Ask a person", variant: "amber" },
  person_only: { label: "Left to a person", variant: "muted" },
  stop: { label: "Stop", variant: "signal" },
};

const DECIDED_BY: Record<GateResult["decidedBy"]["from"], string> = {
  name: "The control's name",
  dialog: "The dialog's name",
  submit: "It submits a form",
  role: "The control's role",
  kind: "The kind of action",
  url: "The address",
  input_type: "The type of field",
  caller: "What the caller said",
};

const code = "mono-data text-[12px]";

export function AgentsSection() {
  return (
    <SettingsSection
      id="agents"
      eyebrow="Agents"
      title="Agent connections"
      lede="An agent that runs in another program can ask Synforma about an interface action before performing it. Synforma answers by fixed rules, at least as strict as those for its own runs: proceed, ask a person, leave it to a person, or stop. No language model is involved."
    >
      <Connection />
      <GateTrial />
    </SettingsSection>
  );
}

function Connection() {
  const [status, setStatus] = useState<Status>({ state: "loading" });
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    const controller = new AbortController();
    fetch(withBase("/api/mcp/status"), { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { configured?: unknown } | null;
        if (typeof body?.configured !== "boolean") throw new Error("unexpected response shape");
        setStatus({ state: "ok", configured: body.configured });
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setStatus({ state: "error", message: e instanceof Error ? e.message : String(e) });
      });
    return () => controller.abort();
  }, []);

  // Settings renders its sections in the browser only, once the stored settings are read, so there is a location.
  const command = `claude mcp add --transport http synforma ${window.location.origin}${withBase("/api/mcp")} --header "Authorization: Bearer YOUR_TOKEN"`;

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  };

  return (
    <>
      <FieldRow label="Server status" hint="Read from /api/mcp/status. The token stays on the server.">
        {status.state === "loading" ? (
          <div className="space-y-2">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-4 w-72" />
          </div>
        ) : status.state === "error" ? (
          <div data-testid="agents-status" data-configured="unavailable">
            <Badge variant="muted">Not available in this build</Badge>
            <StatusLine>The status could not be read ({status.message}). A static export has no server part, so no agent can connect to it.</StatusLine>
          </div>
        ) : status.configured ? (
          <div data-testid="agents-status" data-configured="true">
            <Badge variant="verdant">On</Badge>
            <StatusLine>Programs that send a configured token can call three tools: check actions, read the rules, structure an objective.</StatusLine>
          </div>
        ) : (
          <div data-testid="agents-status" data-configured="false">
            <Badge variant="muted">Off</Badge>
            <StatusLine>
              Set <code className={code}>SYNFORMA_MCP_TOKEN</code> on the server to a random value of at least 32 characters without spaces, for example from <code className={code}>openssl rand -hex 32</code>, and restart the server. Any other value is ignored.
            </StatusLine>
          </div>
        )}
      </FieldRow>

      {status.state === "ok" ? (
        <FieldRow
          label="Connect an agent"
          hint={`The command for Claude Code. Replace YOUR_TOKEN with the server's token.${status.configured ? "" : " It works once the token is set."}`}
        >
          <pre data-testid="agents-command" tabIndex={0} aria-label="Command to connect an agent" className="mono-data whitespace-pre-wrap break-words rounded-lg border border-line bg-surface p-3.5 text-[12px] leading-relaxed text-ink">
            {command}
          </pre>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void onCopy()}>
            Copy command
          </Button>
          {copy === "copied" ? <StatusLine tone="verdant">Copied.</StatusLine> : copy === "failed" ? <StatusLine tone="signal">Clipboard access was denied by the browser. Select the command and copy it.</StatusLine> : null}
        </FieldRow>
      ) : null}
    </>
  );
}

/** The gate itself, called in the browser as an outside agent would call it. Nothing entered here is sent or stored. */
function GateTrial() {
  const [kind, setKind] = useState<ProposedKind>("click");
  const [name, setName] = useState("Create order");
  const [role, setRole] = useState<ElementRole | "">("button");
  const [dialogName, setDialogName] = useState("");
  const [form, setForm] = useState<"" | "yes" | "no">("");

  const inForm = form === "" ? undefined : form === "yes";
  const result = gateAction({ kind, name, role: role || undefined, dialogName: dialogName.trim() || undefined, inForm }, { kind: "outside_agent" });
  const verdict = VERDICT[result.verdict];

  return (
    <FieldRow
      label="Try the gate"
      hint={
        <>
          <p>Describe an action as an agent would. The answer is the one the agent gets. It is worked out in this browser; nothing is sent or stored.</p>
          <p className="mt-2 text-graphite">The gate judges what an agent tells it. It does not control the agent.</p>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="gate-kind">Action</Label>
          <NativeSelect id="gate-kind" data-testid="gate-kind" value={kind} onChange={(e) => setKind(e.target.value as ProposedKind)}>
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>{k.label}</option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="gate-role">Role</Label>
          <NativeSelect id="gate-role" data-testid="gate-role" value={role} onChange={(e) => setRole(e.target.value as ElementRole | "")}>
            {ROLES.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
            <option value="">not known</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="gate-name">Name of the control</Label>
          <Input id="gate-name" data-testid="gate-name" value={name} maxLength={300} autoComplete="off" placeholder="Delete order" onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="gate-dialog">Title of its dialog, if any</Label>
          <Input id="gate-dialog" data-testid="gate-dialog" value={dialogName} maxLength={300} autoComplete="off" placeholder="Delete all records?" onChange={(e) => setDialogName(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="gate-form">Stands in a form</Label>
          <NativeSelect id="gate-form" data-testid="gate-form" value={form} onChange={(e) => setForm(e.target.value as "" | "yes" | "no")}>
            <option value="">not known</option>
            <option value="yes">yes</option>
            <option value="no">no</option>
          </NativeSelect>
        </div>
      </div>

      <div role="status" data-testid="gate-result" className="mt-4 rounded-lg border border-line bg-surface p-4">
        <div data-testid="gate-verdict" data-verdict={result.verdict} className="flex flex-wrap items-center gap-2">
          <Badge variant={verdict.variant}>{verdict.label}</Badge>
          <span className="mono-data text-[12px] text-slate">{result.verdict}</span>
        </div>
        <p className="mt-3 text-sm leading-relaxed text-ink [overflow-wrap:anywhere]">{result.reason}</p>
        <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px] leading-relaxed [overflow-wrap:anywhere]">
          <dt className="text-slate">Class</dt>
          <dd className="text-graphite">{result.actionClass[0]}: {ACTION_CLASS_LABEL[result.actionClass]}</dd>
          <dt className="text-slate">Decided by</dt>
          <dd className="text-graphite">
            {DECIDED_BY[result.decidedBy.from]}
            {result.decidedBy.word ? <>, the word &ldquo;{result.decidedBy.word}&rdquo;</> : null}
          </dd>
          <dt className="text-slate">Next</dt>
          <dd className="text-graphite">{result.next}</dd>
        </dl>
      </div>
    </FieldRow>
  );
}
