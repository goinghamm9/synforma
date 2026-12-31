import Anthropic from "@anthropic-ai/sdk";
import { ProviderError, redact, tokenUsage, type GenerateJSONInput, type GenerateJSONResult, type LLMProvider, type TokenUsage } from "./provider";

/**
 * Claude provider (Anthropic API) using @anthropic-ai/sdk.
 *
 * Structured output: `output_config.format` with the task's JSON Schema, so the
 * model's reply is constrained to the shape the route expects. The route still
 * validates with Zod and retries once with a corrective instruction, which is
 * why this provider strips the value constraints (lengths, ranges, patterns)
 * that the grammar cannot express: Zod enforces them afterwards.
 *
 * Thinking is always on for this model family and is controlled by effort
 * alone, so no thinking, sampling, prefill or tool_choice field is sent.
 *
 * Refusal fallback: a safety classifier can decline a harmless request. With
 * `fallbacks: "default"` the API then runs the same request on the model
 * Anthropic recommends for that category, inside the same call. "default"
 * rather than a named model, because a list is a 400 on models without
 * fallbacks, which ANTHROPIC_MODEL may select. ANTHROPIC_FALLBACKS=off
 * removes the parameter and its beta header.
 *
 * Server only. The key never leaves this process and never appears in errors.
 */

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-6";

/** Thinking counts toward this limit as well as the JSON; at low effort the largest task (field mapping) stays well under it. */
const MAX_OUTPUT_TOKENS = 8192;

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AnthropicProviderOptions {
  /** Let the API answer a declined request with the recommended fallback model. Default true. */
  fallbacks?: boolean;
  fetchImpl?: typeof fetch;
}

export class AnthropicProvider implements LLMProvider {
  readonly name = "claude";
  readonly model: string;
  readonly maxOutputTokens: number;
  private readonly client: Anthropic;
  private readonly apiKey: string;
  private readonly fallbacks: boolean;

  constructor(apiKey: string, model: string = DEFAULT_ANTHROPIC_MODEL, options: AnthropicProviderOptions = {}) {
    this.apiKey = apiKey;
    this.model = model;
    this.fallbacks = options.fallbacks ?? true;
    // After a declined request the fallback writes under a limit of its own, and the usage covers both.
    this.maxOutputTokens = MAX_OUTPUT_TOKENS * (this.fallbacks ? 2 : 1);
    // No retry in the SDK: it sleeps for as long as Retry-After says, which turned a rate limit into the route's timeout.
    this.client = new Anthropic({ apiKey, maxRetries: 0, fetch: options.fetchImpl });
  }

  async generateJSON({ system, user, schema, signal }: GenerateJSONInput): Promise<GenerateJSONResult> {
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system,
          messages: [{ role: "user", content: user }],
          // Planning tasks are extraction and mapping, not open-ended reasoning. Low effort keeps a call well
          // inside the route's deadline (planner/deadlines.ts), so that a corrective retry still fits.
          output_config: { effort: "low", format: { type: "json_schema", schema: toOutputSchema(schema) } },
          ...(this.fallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
        },
        { signal },
      );
    } catch (e) {
      if (signal?.aborted) throw new ProviderError("planner timed out", "aborted");
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new ProviderError("Anthropic rejected the API key", "auth", { status: e.status });
      if (e instanceof Anthropic.APIError) throw new ProviderError(redact(`Anthropic API ${e.status ?? ""}: ${e.message}`, this.apiKey), "transport", { status: e.status });
      throw new ProviderError(redact(e instanceof Error ? e.message : String(e), this.apiKey), "transport");
    }
    const usage = billedUsage(response.usage);
    // The answer is the last text block: thinking and fallback blocks can come before it.
    const text = response.content.filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text").at(-1)?.text ?? "";
    // The stop reason decides whether the content means anything, so it is read first.
    if (response.stop_reason === "refusal") throw new ProviderError("the model declined this request", "output", { usage });
    if (response.stop_reason === "max_tokens" || response.stop_reason === "model_context_window_exceeded") throw new ProviderError("the model's output was cut off", "output", { usage, answerChars: text.length });
    if (response.stop_reason === "schema_enforcement_failed") throw new ProviderError("the model's output never matched the schema", "output", { retryable: true, usage, answerChars: text.length });
    try {
      return { value: JSON.parse(text) as unknown, modelReported: response.model, usage };
    } catch {
      throw new ProviderError("the model returned output that is not JSON", "output", { usage, answerChars: text.length });
    }
  }
}

/**
 * Tokens of every attempt inside one call. After a refusal fallback the top-level counts cover only the attempt that
 * produced the message; `iterations` lists each one, the declined attempt included.
 */
function billedUsage(usage: Anthropic.Beta.BetaUsage | undefined): TokenUsage | undefined {
  const attempts = Array.isArray(usage?.iterations) ? usage.iterations : [];
  const sum = (key: "input_tokens" | "output_tokens") => {
    const counts = attempts.map((a) => a[key]).filter((n) => typeof n === "number");
    return counts.length ? counts.reduce((a, b) => a + b, 0) : usage?.[key];
  };
  return tokenUsage(sum("input_tokens"), sum("output_tokens"));
}

/** Keywords that describe values rather than structure. Zod checks them after the fact. */
const VALUE_CONSTRAINTS = new Set(["minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems", "pattern", "format", "multipleOf", "uniqueItems", "default", "examples"]);

/** Structure-only copy of a JSON Schema: objects are closed, value constraints removed, everything else kept. */
export function toOutputSchema(schema: unknown): Record<string, unknown> {
  const out = walk(schema);
  return typeof out === "object" && out !== null && !Array.isArray(out) ? (out as Record<string, unknown>) : { type: "object" };
}

function walk(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(walk);
  if (typeof node !== "object" || node === null) return node;
  const source = node as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (VALUE_CONSTRAINTS.has(key)) continue;
    if (key === "properties" || key === "$defs" || key === "definitions") {
      const map = value as Record<string, unknown>;
      result[key] = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, walk(v)]));
    } else {
      result[key] = walk(value);
    }
  }
  if (result.type === "object" && result.properties && result.additionalProperties === undefined) result.additionalProperties = false;
  return result;
}
