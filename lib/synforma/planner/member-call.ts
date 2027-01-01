import type { MemberCall } from "../ensemble/types";
import { rememberName } from "../models/answered-names";
import { memberText } from "./protocol";
import { ROUTE_ERRORS, UNREACHABLE } from "./remote";

/**
 * How the planning ensemble asks one of its models: one POST to the planner route, with the model named as a participant.
 * The server decides whether it is one. What comes back is handed on unread; the ensemble checks it.
 */

/** The route's own refusals. They are about the caller and not about a vendor, so every member of the job would get them. */
const FOR_EVERYONE = ["rate limit exceeded", "daily planner budget reached"];
/** Seconds, when such a refusal does not say when to come back. */
const DEFAULT_WAIT = 60;

/** One per planner: it remembers the last refusal that concerns everyone, and a member asked after it for the same job is not sent. */
export function createMemberCall(endpoint = `${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/api/planner`): MemberCall {
  /** `job` is the request as text: every member of a job gets the same one. */
  let refused: { job: string; error: string; until: number } | undefined;

  return async ({ provider, place }, request, signal) => {
    try {
      const job = JSON.stringify(request);
      if (refused && refused.job === job && Date.now() < refused.until) return { ok: false, error: refused.error };
      const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...request, member: memberText({ provider, place }) }), signal });
      const body: unknown = await res.json();
      const { result, error: said, ...meta } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (res.status === 200) {
        rememberName({ provider, place }, meta.modelReported);
        return { ok: true, result, meta };
      }
      const error = ROUTE_ERRORS.find((known) => known === said) ?? UNREACHABLE;
      if (FOR_EVERYONE.includes(error)) refused = { job, error, until: Date.now() + (typeof meta.retryAfterSeconds === "number" ? meta.retryAfterSeconds : DEFAULT_WAIT) * 1_000 };
      return { ok: false, error, meta };
    } catch {
      // No connection, a call given up at the deadline, or an answer that is not JSON. A caught message can hold foreign text.
      return { ok: false, error: UNREACHABLE };
    }
  };
}
