import { ProviderError, redact, tokenUsage, type GenerateJSONInput, type GenerateJSONResult, type LLMProvider } from "./provider";
import { toOutputSchema } from "./anthropic-provider";
import { reportedModelId } from "../../models/server/model-id";

/**
 * OpenAI-compatible chat-completions provider, used for OpenAI itself, for
 * Grok (xAI serves the same wire format at api.x.ai) and for the named
 * endpoints of models/server/registry.ts. Plain fetch, no SDK.
 *
 * Structured output: `response_format: { type: "json_schema" }` with the
 * task's JSON Schema (structure only, as for Claude; Zod enforces the value
 * constraints afterwards and the route retries once with a corrective
 * instruction). Reasoning models (gpt-5 family, o-series) take a low
 * reasoning effort so a call stays inside the route's deadline; other models
 * take a low temperature.
 *
 * An endpoint is a server somebody runs, often on a private address, and an
 * error message reaches the browser. So its errors name the endpoint and the
 * status only, never what it answered or where it is; the same holds for a
 * vendor whose base URL the operator set. A redirect of an endpoint is
 * refused rather than followed to an address nobody configured. The model id
 * a server reports reaches the browser as well: anything that could be an
 * address, a path or the key is left out (models/server/model-id.ts).
 *
 * Server only. The key never leaves this process and never appears in errors.
 */

export const DEFAULT_OPENAI_MODEL = "gpt-5-mini";
export const OPENAI_API_BASE = "https://api.openai.com/v1";
export const DEFAULT_XAI_MODEL = "grok-4-fast-non-reasoning";
export const XAI_API_BASE = "https://api.x.ai/v1";

/** Output tokens are the planner's JSON only; the largest task (field mapping) stays well under this. */
const MAX_OUTPUT_TOKENS = 8192;

/** Models whose API takes a reasoning effort instead of a temperature. */
const REASONING_MODEL_RE = /^(gpt-5|o[1-9]|grok-[0-9.]+(-fast)?-reasoning)/i;

/** How a server is asked for JSON: constrained to the schema, or any JSON object with the schema in the instructions. */
export type StructuredOutput = "json_schema" | "json_object";

export interface OpenAICompatibleOptions {
  /** Vendor id shown in the UI ("openai", "grok", an endpoint's name). */
  name: string;
  /** Vendor name for error messages ("OpenAI", "xAI"). */
  vendor: string;
  /** Without one no authorization header is sent. */
  apiKey?: string;
  model: string;
  baseUrl: string;
  /** Default json_schema. */
  structuredOutput?: StructuredOutput;
  /** A named endpoint rather than a vendor: no guess from the model id, no redirects, and errors without upstream text. */
  isEndpoint?: boolean;
  /** A vendor's name at an address the operator set (OPENAI_BASE_URL): who answers there is as unknown as an endpoint, so its errors go without upstream text too. */
  isOwnServer?: boolean;
  fetchImpl?: typeof fetch;
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string;
  readonly model: string;
  readonly maxOutputTokens = MAX_OUTPUT_TOKENS;
  private readonly vendor: string;
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly structuredOutput: StructuredOutput;
  private readonly isEndpoint: boolean;
  /** Errors reach the browser. What such a server writes in them can name machines and keys of the operator's network. */
  private readonly hidesUpstream: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(o: OpenAICompatibleOptions) {
    this.name = o.name;
    this.vendor = o.vendor;
    this.apiKey = o.apiKey;
    this.model = o.model;
    this.baseUrl = o.baseUrl.replace(/\/+$/, "");
    this.structuredOutput = o.structuredOutput ?? "json_schema";
    this.isEndpoint = o.isEndpoint ?? false;
    this.hidesUpstream = this.isEndpoint || (o.isOwnServer ?? false);
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  async generateJSON({ system, user, schema, signal }: GenerateJSONInput): Promise<GenerateJSONResult> {
    const reasoning = !this.isEndpoint && REASONING_MODEL_RE.test(this.model);
    const outputSchema = toOutputSchema(schema);
    const jsonObject = this.structuredOutput === "json_object";
    const body: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: "system", content: jsonObject ? `${system}\n\nReturn one JSON object that matches this JSON Schema:\n${JSON.stringify(outputSchema)}` : system },
        { role: "user", content: user },
      ],
      response_format: jsonObject ? { type: "json_object" } : { type: "json_schema", json_schema: { name: "planner_result", schema: outputSchema } },
      ...(reasoning ? { reasoning_effort: "low", max_completion_tokens: MAX_OUTPUT_TOKENS } : { temperature: 0.2, max_tokens: MAX_OUTPUT_TOKENS }),
    };
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}), "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal,
        ...(this.isEndpoint ? { redirect: "error" as const } : {}),
      });
      text = await res.text();
    } catch (e) {
      if (signal?.aborted) throw new ProviderError("planner timed out", "aborted");
      if (this.hidesUpstream) throw new ProviderError(`${this.vendor} unreachable`, "transport");
      throw new ProviderError(redact(`${this.vendor} unreachable: ${e instanceof Error ? e.message : String(e)}`, this.apiKey), "transport");
    }
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const envelope = json as { model?: unknown; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null } | null;
    const usage = tokenUsage(envelope?.usage?.prompt_tokens, envelope?.usage?.completion_tokens);
    if (res.status === 401 || res.status === 403) throw new ProviderError(`${this.vendor} rejected the API key (${res.status})`, "auth", { status: res.status });
    if (!res.ok) {
      const message = this.hidesUpstream ? `${this.vendor} answered HTTP ${res.status}` : `${this.vendor} API ${res.status}: ${redact(errorMessage(json) || text.slice(0, 200), this.apiKey)}`;
      throw new ProviderError(message, "transport", { status: res.status, usage });
    }
    const choice = (json as { choices?: { message?: { content?: unknown; refusal?: unknown }; finish_reason?: string }[] } | null)?.choices?.[0];
    if (!choice) throw new ProviderError(`${this.vendor} returned no choices`, "output", { usage });
    const content = choice.message?.content;
    const output = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part === "object" && part && "text" in part ? String((part as { text: unknown }).text) : "")).join("") : "";
    if (choice.message?.refusal) throw new ProviderError("the model declined this request", "output", { usage });
    if (choice.finish_reason === "length") throw new ProviderError("the model's output was cut off", "output", { usage, answerChars: output.length });
    if (!output.trim()) throw new ProviderError(`${this.vendor} returned an empty response`, "output", { usage });
    try {
      return { value: JSON.parse(stripFences(output)) as unknown, modelReported: reportedModelId(envelope?.model, { asked: this.model, baseUrl: this.baseUrl, apiKey: this.apiKey }), usage };
    } catch {
      throw new ProviderError("the model returned output that is not JSON", "output", { usage, answerChars: output.length });
    }
  }
}

function errorMessage(json: unknown): string {
  if (typeof json !== "object" || json === null) return "";
  const err = (json as { error?: unknown }).error;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string") return (err as { message: string }).message;
  return "";
}

/** Models occasionally wrap JSON in a markdown fence despite the response format. */
function stripFences(text: string): string {
  const trimmed = text.trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return m ? m[1] : trimmed;
}
