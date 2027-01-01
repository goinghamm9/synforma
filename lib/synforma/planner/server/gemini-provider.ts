import { ApiError, GoogleGenAI, type GenerateContentResponse } from "@google/genai";
import { ProviderError, tokenUsage, type GenerateJSONInput, type GenerateJSONResult, type LLMProvider } from "./provider";

/**
 * Gemini provider (Google AI Studio API) using @google/genai.
 *
 * Structured output: responseMimeType "application/json" + responseSchema.
 * The Gemini `responseSchema` field takes an OpenAPI-3.0 subset with
 * upper-case type names, so the standard JSON Schema handed to every provider
 * is converted here rather than written twice.
 */

export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

export class GeminiProvider implements LLMProvider {
  readonly name = "gemini";
  readonly model: string;
  private readonly client: GoogleGenAI;
  private readonly apiKey: string;

  constructor(apiKey: string, model: string = DEFAULT_GEMINI_MODEL) {
    this.apiKey = apiKey;
    this.model = model;
    this.client = new GoogleGenAI({ apiKey });
  }

  async generateJSON({ system, user, schema, signal }: GenerateJSONInput): Promise<GenerateJSONResult> {
    let response: GenerateContentResponse;
    try {
      response = await this.client.models.generateContent({
        model: this.model,
        contents: user,
        config: {
          responseMimeType: "application/json",
          responseSchema: toGeminiSchema(schema),
          systemInstruction: system,
          temperature: 0.2,
          abortSignal: signal,
        },
      });
    } catch (e) {
      if (signal?.aborted) throw new ProviderError("request aborted", "aborted");
      const message = e instanceof Error ? e.message : String(e);
      const kind = /401|403|API key|permission|unauthenticated/i.test(message) ? "auth" : "transport";
      // What the vendor wrote decides the kind and goes no further.
      const status = e instanceof ApiError ? e.status : undefined;
      throw new ProviderError(kind === "auth" ? "Gemini rejected the API key" : status ? `Gemini answered HTTP ${status}` : "Gemini unreachable", kind, { status });
    }
    const meta = response.usageMetadata;
    // Gemini counts thinking apart from the answer; both are generated output.
    const generated = meta?.candidatesTokenCount === undefined && meta?.thoughtsTokenCount === undefined ? undefined : (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0);
    const usage = tokenUsage(meta?.promptTokenCount, generated);
    const text = response.text;
    if (!text || !text.trim()) throw new ProviderError("Gemini returned an empty response", "output", { usage });
    try {
      return { value: JSON.parse(stripFences(text)) as unknown, modelReported: response.modelVersion, usage };
    } catch {
      throw new ProviderError("Gemini returned text that is not valid JSON", "output", { usage, answerChars: text.length });
    }
  }
}

/** Models occasionally wrap JSON in a markdown fence despite the mime type. */
function stripFences(text: string): string {
  const trimmed = text.trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return m ? m[1] : trimmed;
}

type GeminiSchema = Record<string, unknown>;

/**
 * Convert a standard JSON Schema object into Gemini's `Schema` shape:
 *   - `type` becomes upper-case (and `["string","null"]` becomes nullable)
 *   - `properties` keeps its declaration order via `propertyOrdering`
 *   - length/item bounds are strings (int64 in the API)
 *   - keywords Gemini does not accept (`$schema`, `additionalProperties`) are dropped
 */
export function toGeminiSchema(schema: Record<string, unknown>): GeminiSchema {
  const out: GeminiSchema = {};
  const rawType = schema.type;
  if (Array.isArray(rawType)) {
    const nonNull = rawType.filter((t) => t !== "null");
    if (nonNull.length) out.type = String(nonNull[0]).toUpperCase();
    if (rawType.includes("null")) out.nullable = true;
  } else if (typeof rawType === "string") {
    out.type = rawType.toUpperCase();
  }
  for (const key of ["description", "format", "title", "minimum", "maximum", "nullable", "enum", "required", "default"] as const) {
    if (schema[key] !== undefined) out[key] = schema[key];
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (schema[key] !== undefined) out[key] = String(schema[key]);
  }
  if (schema.properties && typeof schema.properties === "object") {
    const props = schema.properties as Record<string, Record<string, unknown>>;
    const converted: Record<string, GeminiSchema> = {};
    for (const [name, sub] of Object.entries(props)) converted[name] = toGeminiSchema(sub);
    out.properties = converted;
    out.propertyOrdering = Object.keys(props);
  }
  if (schema.items && typeof schema.items === "object") out.items = toGeminiSchema(schema.items as Record<string, unknown>);
  if (Array.isArray(schema.anyOf)) out.anyOf = (schema.anyOf as Record<string, unknown>[]).map(toGeminiSchema);
  return out;
}
