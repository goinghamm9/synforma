/**
 * POST /api/planner against a stand-in for the vendor's API (no browser, no key, no network). Run from synforma/:
 *   npx --yes tsx@4 verify/planner-route.spec.ts
 * Verifies: the 200 body carries the reported model, usage over all attempts and latency; an answer that fails the
 * content checks gets one corrective retry and then 502 with the issues; an answer the vendor discarded for never
 * matching the schema is asked for again unchanged; a refusal is not retried; a spliced or empty answer to a single
 * sentence is rejected; the key is in no body; the route fills in what the model is not asked for and still rejects
 * both recorded answers; PLANNER_TIMEOUT_MS is clamped, one deadline covers both attempts, and the deadlines of route,
 * browser and host are in order.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { POST } from "../app/api/planner/route";
import { keywordsOf } from "../lib/synforma/interaction/grounding";
import { HOST_LIMIT_MS, REMOTE_DEADLINE_MS, ROUTE_DEADLINE_MS, routeDeadlineMs } from "../lib/synforma/planner/deadlines";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import type { PlannerRequest } from "../lib/synforma/planner/protocol";
import { STORE_TIMEOUT_MS } from "../lib/synforma/server/guard/budget";
import { TARGET_APPS } from "../lib/synforma/targets";
import type { ParsedObjective } from "../lib/synforma/types";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

const KEY = "sk-ant-FAKEKEY-abcdefghijklmnopqrstuvwxyz0123456789";
for (const name of ["PLANNER_PROVIDER", "ANTHROPIC_MODEL", "ANTHROPIC_FALLBACKS", "PLANNER_TIMEOUT_MS"]) delete process.env[name];
process.env.ANTHROPIC_API_KEY = KEY;

/** `afterMs`: how long the vendor takes; Infinity never answers. */
type Answer = { stop_reason: string; value?: unknown; afterMs?: number } | { status: number };
let answers: Answer[] = [];
let sent: string[] = [];
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  sent.push((JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0].content);
  const a = answers.shift();
  if (!a) throw new Error("no answer prepared");
  if ("status" in a) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `bad request for ${KEY}` } }), { status: a.status, headers: { "content-type": "application/json" } });
  if (a.afterMs === Infinity) return new Promise<Response>(() => {});
  if (a.afterMs) await new Promise((resolve) => setTimeout(resolve, a.afterMs));
  const content = a.value === undefined ? [] : [{ type: "text", text: JSON.stringify(a.value), citations: null }];
  return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6-reported", content, stop_reason: a.stop_reason, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 200 } }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const target = TARGET_APPS[0];
const post = (...prepared: Answer[]) => postObjective(target.objective, ...prepared);
const postObjective = (objectiveText: string, ...prepared: Answer[]) => postRequest({ task: "parseObjective", objectiveText, appName: target.name }, ...prepared);
async function postRequest(body: PlannerRequest, ...prepared: Answer[]) {
  answers = prepared;
  sent = [];
  const res = await POST(
    new Request("http://localhost/api/planner", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> & { usage?: { inputTokens?: number; outputTokens?: number }; issues?: string[] } };
}

(async () => {
  const good = await new HeuristicPlanner().parseObjective({ objectiveText: target.objective, appName: target.name });
  const garbled = { ...good, title: "Create a record.," };
  const ok: Answer = { stop_reason: "end_turn", value: good };

  const first = await post(ok);
  check("200 carries provider, model, modelReported, usage, latencyMs and attempts", first.status === 200 && first.body.provider === "claude" && first.body.model === "claude-opus-5-6" && first.body.modelReported === "claude-opus-5-6-reported" && first.body.usage?.inputTokens === 1000 && first.body.usage?.outputTokens === 200 && typeof first.body.latencyMs === "number" && first.body.attempts === 1, first.text.slice(-200));

  const corrected = await post({ stop_reason: "end_turn", value: garbled }, ok);
  check("a garbled answer gets a corrective retry; usage covers both attempts", corrected.status === 200 && corrected.body.attempts === 2 && corrected.body.usage?.inputTokens === 2000 && corrected.body.usage?.outputTokens === 400);
  check("the retry names the issue", sent.length === 2 && sent[1].startsWith(sent[0]) && /title: ends in a full stop followed by a comma/.test(sent[1]));

  const twice = await post({ stop_reason: "end_turn", value: garbled }, { stop_reason: "end_turn", value: garbled });
  check("garbled twice → 502 with the issues and the accounting", twice.status === 502 && twice.body.error === "planner output failed validation" && (twice.body.issues ?? []).length === 1 && twice.body.attempts === 2 && twice.body.usage?.outputTokens === 400, twice.text);

  const resent = await post({ stop_reason: "schema_enforcement_failed", value: { title: "half" } }, ok);
  check("schema_enforcement_failed → the same request again, then 200", resent.status === 200 && resent.body.attempts === 2 && sent.length === 2 && sent[0] === sent[1] && resent.body.usage?.inputTokens === 2000);

  const never = await post({ stop_reason: "schema_enforcement_failed" }, { stop_reason: "schema_enforcement_failed" });
  check("schema_enforcement_failed twice → 502", never.status === 502 && never.body.attempts === 2 && sent.length === 2, never.text);

  const refused = await post({ stop_reason: "refusal" }, ok);
  check("a refusal → 502, not retried", refused.status === 502 && refused.body.attempts === 1 && sent.length === 1, refused.text);

  const sentence = "Create a deal for Example Co worth 5000 dollars and set the close date within 30 days";
  const recorded = (JSON.parse(readFileSync(path.join(__dirname, "fixtures", "planner-probe3.json"), "utf8")) as { result: ParsedObjective }).result;
  const respliced = { ...recorded, requirements: recorded.requirements.map((r) => ({ ...r, text: r.text.replace(/,$/, "") })) };
  const splice = await postObjective(sentence, { stop_reason: "end_turn", value: respliced }, { stop_reason: "end_turn", value: respliced });
  check("a splice without the recorded tail → 502", splice.status === 502 && splice.body.attempts === 2 && (splice.body.issues ?? []).some((i) => /^requirements\.0\.text: goes on/.test(i)), splice.text);
  const empty = { ...recorded, title: "", targetBehavior: "", requirements: [], successDefinition: "" };
  check("an empty answer to a single sentence → 502", (await postObjective(sentence, { stop_reason: "end_turn", value: empty }, { stop_reason: "end_turn", value: empty })).status === 502);

  // What the model is not asked for. The recorded answers are sent as the model would give them now, without keywords.
  type Requirements = { requirements: { text: string; keywords?: string[] }[] };
  const unasked = (answer: ParsedObjective) => ({ ...answer, requirements: answer.requirements.map(({ keywords: _unused, ...r }) => r) });
  const filled = await post({ stop_reason: "end_turn", value: unasked(good) });
  check("an answer without keywords → 200 at the first attempt, with the browser's keywords", filled.status === 200 && filled.body.attempts === 1 && (filled.body.result as Requirements).requirements.every((r) => r.keywords?.length && JSON.stringify(r.keywords) === JSON.stringify(keywordsOf(r.text))), filled.text.slice(0, 200));
  for (const [file, objectiveText] of [["planner-probe2.json", "Add a new contact named Test Person at Example Co with the email test@example.com"], ["planner-probe3.json", sentence]]) {
    const answer = unasked((JSON.parse(readFileSync(path.join(__dirname, "fixtures", file), "utf8")) as { result: ParsedObjective }).result);
    const r = await postObjective(objectiveText, { stop_reason: "end_turn", value: answer }, { stop_reason: "end_turn", value: answer });
    check(`${file}: the recorded garbled answer → 502`, r.status === 502 && r.body.error === "planner output failed validation" && (r.body.issues ?? []).some((i) => /^requirements\.0\.text: /.test(i)), JSON.stringify(r.body.issues));
  }
  const mapping = { mappings: [{ requirementId: good.requirements[0].id, fieldKey: "f:name", stateId: "s1", confidence: 0.8 }], stepModes: [{ stateId: "s1", mode: "assist", rationale: "Values come from the record." }] };
  const mapped = await postRequest({ task: "mapFields", parsed: good, states: [{ id: "s1", label: "Basics", route: "/new", fields: [{ key: "f:name", name: "Name", role: "textbox" }] }] }, { stop_reason: "end_turn", value: mapping });
  check("a mapping without a rationale → 200, in the shape the browser expects", mapped.status === 200 && mapped.body.attempts === 1 && (mapped.body.result as { mappings: { rationale: string }[] }).mappings[0].rationale === "", mapped.text);

  // Deadlines.
  check("the largest route deadline, the budget update, the browser's deadline and the host's limit are in order", ROUTE_DEADLINE_MS.min < ROUTE_DEADLINE_MS.default && ROUTE_DEADLINE_MS.default < ROUTE_DEADLINE_MS.max && ROUTE_DEADLINE_MS.max + STORE_TIMEOUT_MS < REMOTE_DEADLINE_MS && REMOTE_DEADLINE_MS < HOST_LIMIT_MS);
  const read = [undefined, "", "abc", "12s", "-1", "15000", " 15000 ", "20", "0", "60000", "9".repeat(400)].map(routeDeadlineMs);
  check("PLANNER_TIMEOUT_MS: default 20000, anything unreadable too, clamped to 5000 to 25000", read.join() === "20000,20000,20000,20000,20000,15000,15000,5000,5000,25000,25000", read.join());
  process.env.PLANNER_TIMEOUT_MS = "1";
  const startedAt = Date.now();
  const late = await post({ stop_reason: "end_turn", value: garbled, afterMs: 2_000 }, { stop_reason: "end_turn", value: good, afterMs: Infinity });
  const took = Date.now() - startedAt;
  check("one deadline covers both attempts: 2 s for the first leaves 3 s for the retry, then 504", late.status === 504 && late.body.error === "planner timed out" && late.body.attempts === 2 && took >= 4_900 && took < 6_500, `${took} ms ${late.text}`);
  delete process.env.PLANNER_TIMEOUT_MS;

  const bad = await post({ status: 400 });
  check("a vendor error → 502 with its status and nothing of what the vendor wrote (point 33 of the wiring brief)", bad.status === 502 && !bad.text.includes("FAKEKEY") && !bad.text.includes("[redacted]") && bad.body.detail === "Anthropic answered HTTP 400", bad.text);

  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
