/**
 * Provider abstraction for the server-side planner.
 *
 * A provider turns (system prompt, user prompt, response JSON schema) into a
 * parsed JSON value. It knows nothing about Synforma's tasks: prompts.ts
 * decides what to ask, protocol.ts decides what is acceptable, and the route
 * handler validates. Any LLM vendor that can produce schema-constrained JSON
 * can sit behind this interface (see ./index.ts for how to add one).
 *
 * Server only. Never import from client components.
 */

export interface GenerateJSONInput {
  /** Standing instructions: role, rules, tone. */
  system: string;
  /** The task and its data. */
  user: string;
  /** Standard JSON Schema (draft 2020-12 subset) describing the expected response. */
  schema: Record<string, unknown>;
  /** Abort when the route's deadline passes. */
  signal?: AbortSignal;
}

/** Tokens as the vendor reported them. Absent fields were not reported, never estimated. */
export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface GenerateJSONResult {
  /** The parsed, unvalidated JSON value. */
  value: unknown;
  /** The model id the vendor says produced the answer; it can differ from the one requested (aliases, fallbacks). */
  modelReported?: string;
  usage?: TokenUsage;
}

export interface LLMProvider {
  /** Short vendor id shown in the UI ("claude", "gemini"). Never a secret. */
  readonly name: string;
  /** Model id shown in the UI ("claude-opus-5-6", "gemini-2.5-flash"). */
  readonly model: string;
  /** The most tokens one call can write under the limit the request sets, thinking included. Absent: the request sets none. */
  readonly maxOutputTokens?: number;
  /**
   * Generate a JSON value that should match `schema`. Providers return the
   * parsed value without validating it: the caller validates with Zod and
   * retries with a corrective instruction when needed.
   */
  generateJSON(input: GenerateJSONInput): Promise<GenerateJSONResult>;
}

/**
 * Key, payment, access, unknown model, size, rate limit, overload. Not every 4xx: a server that constrains the output can
 * run the model and then answer 400 or 422 because the JSON failed.
 */
const REFUSALS = new Set([401, 402, 403, 404, 413, 429, 529]);

/** Raised by providers for transport, authentication or malformed-output failures. Messages never contain secrets. */
export class ProviderError extends Error {
  /** True when sending the same request again can succeed (the output never matched the schema). */
  readonly retryable: boolean;
  /** Tokens the failed call still used, when the vendor reported them. */
  readonly usage?: TokenUsage;
  /** Length of the text the model did write, when it was of no use: what an estimate of its tokens is made from. */
  readonly answerChars: number;
  /** The HTTP status of a vendor's error answer. */
  readonly status?: number;

  constructor(
    message: string,
    readonly kind: "transport" | "auth" | "output" | "aborted" = "transport",
    options: { retryable?: boolean; usage?: TokenUsage; answerChars?: number; status?: number } = {},
  ) {
    super(message);
    this.name = "ProviderError";
    this.retryable = options.retryable ?? false;
    this.usage = options.usage;
    this.answerChars = options.answerChars ?? 0;
    this.status = options.status;
  }

  get rateLimited(): boolean {
    return this.status === 429;
  }

  /** True when the vendor turned the request away before any model ran, so it used nothing. */
  get refusedByVendor(): boolean {
    return this.status !== undefined && REFUSALS.has(this.status);
  }
}

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/** Usage from vendor fields that may be missing, null or not a count; undefined when the vendor reported neither. */
export function tokenUsage(input: unknown, output: unknown): TokenUsage | undefined {
  const usage: TokenUsage = {};
  if (isCount(input)) usage.inputTokens = input;
  if (isCount(output)) usage.outputTokens = output;
  return usage.inputTokens === undefined && usage.outputTokens === undefined ? undefined : usage;
}

/** More than any configured model writes in one call, thinking included: the bound where a request sets no limit. */
export const MAX_OUTPUT_COUNT = 65_536;

const CHARS_PER_TOKEN_MAX = 20;

/**
 * Usage without the counts that cannot be true of a call with this prompt and this answer. A named endpoint can be any
 * server, and one wrong count must not use up the day's token budget, nor a tiny one keep a call out of it. The bounds are
 * wide. At most: a character is a few tokens, a schema and a chat template come on top, a fallback inside one call can
 * send the prompt twice, and nothing writes more than its limit, give or take how a server counts. At least: a token is
 * four or five characters of prose or JSON, never twenty on average. (Claude reports a cached prompt apart from its input
 * tokens, but no request here asks for caching.)
 */
export function credibleUsage(usage: TokenUsage | undefined, promptChars: number, answerChars: number, maxOutput = MAX_OUTPUT_COUNT): TokenUsage | undefined {
  const within = (n: number | undefined, min: number, max: number) => (n !== undefined && n >= min && n <= max ? n : undefined);
  return tokenUsage(within(usage?.inputTokens, Math.max(1, promptChars / CHARS_PER_TOKEN_MAX), promptChars * 4 + 10_000), within(usage?.outputTokens, answerChars / CHARS_PER_TOKEN_MAX, maxOutput * 1.1));
}

/** Remove a secret from any string that might reach a log or a response body. */
export function redact(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 6) return text;
  return text.split(secret).join("[redacted]");
}
