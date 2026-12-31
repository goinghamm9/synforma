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
  /**
   * Generate a JSON value that should match `schema`. Providers return the
   * parsed value without validating it: the caller validates with Zod and
   * retries with a corrective instruction when needed.
   */
  generateJSON(input: GenerateJSONInput): Promise<GenerateJSONResult>;
}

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

  /** True when the vendor turned the request away (rate limit, key, bad request, overload) before any model ran, so it used nothing. */
  get refusedByVendor(): boolean {
    return this.status !== undefined && ((this.status >= 400 && this.status < 500) || this.status === 529);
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

/** More than any configured model writes in one call, thinking included. */
export const MAX_OUTPUT_COUNT = 65_536;

/**
 * Usage without the counts that cannot be true of a call with this prompt and this answer. A named endpoint can be any
 * server, and one wrong count must not use up the day's token budget, nor a zero keep a call out of it. The bounds are
 * wide: a character is at most a few tokens, a schema and a chat template come on top, and a fallback inside one call
 * can send the prompt twice.
 */
export function credibleUsage(usage: TokenUsage | undefined, promptChars: number, answerChars: number): TokenUsage | undefined {
  const within = (n: number | undefined, min: number, max: number) => (n !== undefined && n >= min && n <= max ? n : undefined);
  return tokenUsage(within(usage?.inputTokens, 1, promptChars * 4 + 10_000), within(usage?.outputTokens, answerChars ? 1 : 0, MAX_OUTPUT_COUNT));
}

/** Remove a secret from any string that might reach a log or a response body. */
export function redact(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 6) return text;
  return text.split(secret).join("[redacted]");
}
