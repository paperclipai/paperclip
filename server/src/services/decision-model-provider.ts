import { OPENROUTER_ATTRIBUTION_HEADERS } from "@paperclipai/shared/openrouter-attribution";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { experimental_decide as decide, type Experimental_DecisionModel } from "ai";
import { centsToUnits, unitsToCents, type DecisionAnswer, type DecisionProvider, type DecisionRequest } from "@paperclipai/shared";

export interface DecisionProviderReceipt {
  inputTokens: number | null; outputTokens: number | null; providerRequestId: string | null;
  costCents: string | null; costStatus: "reported" | "estimated" | "unpriced";
  pricingProvenance: { source: "provider_reported" | "rate_card" | "unknown"; version?: string; evidence?: string; inputCentsPerMillion?: string };
}
export interface DecisionProviderOutcome { noProviderWork?: boolean; answers?: Record<string, DecisionAnswer>; errorCode?: string; receipt: DecisionProviderReceipt }
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const tokenCount = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 2_147_483_647 ? v : null;
function rejectedResponseData(error: unknown) {
  const value = record(error);
  if (value.data) return record(value.data);
  if (record(value.cause).value) return record(record(value.cause).value);
  // SDK schema rejection may retain only responseBody. Read a bounded body in
  // memory for accounting; never forward it to the ledger, logger, or caller.
  if (typeof value.responseBody === "string" && value.responseBody.length <= 1_000_000) {
    try { return record(JSON.parse(value.responseBody)); } catch { /* Not valid JSON. */ }
  }
  return {};
}
export function decisionReceipt(provider: DecisionProvider, result: unknown): DecisionProviderReceipt {
  const value = record(result), usage = record(value.usage), metadata = record(value.providerMetadata);
  const response = record(value.response);
  const headers = record(response.headers);
  const inputTokens = tokenCount(usage.inputTokens), outputTokens = tokenCount(usage.outputTokens);
  const reported = record(record(metadata.openrouter).usage).cost;
  const base = { inputTokens, outputTokens, providerRequestId: typeof response.id === "string" ? response.id.slice(0, 250) : typeof headers["x-request-id"] === "string" ? headers["x-request-id"].slice(0, 250) : null };
  if (provider === "openrouter" && typeof reported === "number" && Number.isFinite(reported) && reported >= 0) {
    return { ...base, costCents: unitsToCents(centsToUnits(reported * 100)), costStatus: "reported", pricingProvenance: { source: "provider_reported" } };
  }
  // TypeSafe charges input tokens only; output tokens are free.
  if (provider === "typesafe" && inputTokens !== null && inputTokens <= 32_000) {
    return { ...base, costCents: unitsToCents(centsToUnits("4.2") * BigInt(inputTokens) / 1_000_000n), costStatus: "estimated",
      pricingProvenance: { source: "rate_card", version: "typesafe-jev-2026-12-01", inputCentsPerMillion: "4.2000000" } };
  }
  // V1 uses the official default endpoint and bounded short text requests. Decisions has its own rate, not the chat model's rate.
  if (provider === "openai" && inputTokens !== null && inputTokens <= 32_000) {
    return { ...base, costCents: unitsToCents(centsToUnits("10") * BigInt(inputTokens) / 1_000_000n), costStatus: "estimated",
      pricingProvenance: { source: "rate_card", version: "openai-decisions-2026-10-07", inputCentsPerMillion: "10.0000000" } };
  }
  return { ...base, costCents: null, costStatus: "unpriced", pricingProvenance: { source: "unknown" } };
}
/** TypeSafe's fixed native endpoint. Credentials never go to a caller-supplied URL or through a redirect. */
export const TYPESAFE_SYSTEMONE_URL = "https://api.typesafe.ai/v1/systemone";
const probability = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
function probabilities(v: unknown, keys: string[]): Record<string, number> | undefined {
  const entries = Object.entries(record(v)).filter(([key]) => keys.includes(key));
  if (!entries.length || entries.some(([, value]) => probability(value) === null)) return undefined;
  return Object.fromEntries(entries) as Record<string, number>;
}
/** Maps TypeSafe answers onto Paperclip's answer shape. Any answer that does not fit its question is invalid. */
function typesafeAnswers(request: DecisionRequest, raw: unknown): Record<string, DecisionAnswer> | null {
  const answers = record(raw);
  const result: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    const answer = record(answers[id]);
    const confidence = probability(answer.confidence);
    const extra = confidence === null ? {} : { confidence };
    if (question.type === "boolean") {
      const value = probability(answer.noul);
      if (answer.type !== "noul" || value === null) return null;
      result[id] = { type: "boolean", probability: value };
    } else if (question.type === "choice") {
      const keys = Object.keys(question.criteria);
      if (answer.type !== "choice" || typeof answer.choice !== "string" || !keys.includes(answer.choice)) return null;
      const dist = probabilities(answer.probabilities, keys);
      result[id] = { type: "choice", choice: answer.choice, ...(dist ? { probabilities: dist } : {}), ...extra };
    } else {
      const keys = question.criteria.map((_, index) => String(index));
      const score = answer.score;
      if (answer.type !== "score" || typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > keys.length - 1) return null;
      const dist = probabilities(answer.probabilities, keys);
      result[id] = { type: "score", score, ...(dist ? { probabilities: dist } : {}), ...extra };
    }
  }
  return result;
}
async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > 1_000_000) return {};
  try { return JSON.parse(text); } catch { return {}; }
}
async function runTypesafeDecision(input: {
  model: string; apiKey: string; request: DecisionRequest; signal: AbortSignal;
}, request: typeof fetch): Promise<DecisionProviderOutcome> {
  const questions = Object.fromEntries(Object.entries(input.request.questions).map(([id, question]) => [id,
    question.type === "boolean" ? { type: "noul", instructions: question.instructions }
      : { type: question.type, instructions: question.instructions, criteria: question.criteria }]));
  let response: Response;
  try {
    response = await request(TYPESAFE_SYSTEMONE_URL, { method: "POST", redirect: "error", signal: input.signal,
      headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: input.model, state: input.request.state, questions }) });
  } catch {
    return { errorCode: input.signal.aborted ? "timeout" : "provider_failed", receipt: decisionReceipt("typesafe", null) };
  }
  // Never expose provider error messages/bodies; they may contain inputs or credentials.
  const data = record(await readJson(response).catch(() => ({})));
  const requestId = response.headers.get("x-typesafe-request-id") ?? response.headers.get("x-request-id");
  const usage = record(data.usage);
  let receipt = decisionReceipt("typesafe", { usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens },
    response: { id: requestId ?? undefined } });
  if (response.ok) {
    const answers = typesafeAnswers(input.request, data.answers);
    if (answers) return { answers, receipt };
    const refused = Object.values(record(data.answers)).some(answer => record(answer).type === "refusal");
    return { errorCode: refused ? "refused" : "provider_failed", receipt };
  }
  const status = response.status;
  const errorCode = status === 401 || status === 403 ? "provider_auth_failed" : status === 429 ? "provider_rate_limited" : "provider_failed";
  // An explicit authentication/validation rejection occurs before model work.
  const noProviderWork = receipt.costStatus === "unpriced" && [400, 401, 403, 404, 413, 422, 429].includes(status);
  if (noProviderWork) receipt = { ...receipt, inputTokens: 0, outputTokens: 0, costCents: "0.0000000", costStatus: "estimated",
    pricingProvenance: { source: "unknown", evidence: `Provider rejected request before model work (HTTP ${status})` } };
  return { errorCode, receipt, noProviderWork };
}
export async function runDecisionProvider(input: {
  provider: DecisionProvider; model: string; apiKey: string; request: DecisionRequest; signal: AbortSignal;
}, options: { fetch?: typeof fetch } = {}): Promise<DecisionProviderOutcome> {
  if (input.provider === "typesafe") return runTypesafeDecision(input, options.fetch ?? fetch);
  const native = input.provider === "openai"
    ? createOpenAI({ apiKey: input.apiKey, fetch: options.fetch }).decisionModel(input.model)
    : createOpenRouter({ apiKey: input.apiKey, fetch: options.fetch, headers: OPENROUTER_ATTRIBUTION_HEADERS }).evaluationModel(input.model);
  let receipt = decisionReceipt(input.provider, null);
  // Capture only accounting metadata before SDK answer validation/refusal errors.
  const model: Exclude<Experimental_DecisionModel, string> = {
    specificationVersion: "v4", provider: native.provider, modelId: native.modelId, supportedQuestionTypes: native.supportedQuestionTypes,
    async doDecide(args) {
      const response = await ("doDecide" in native ? native.doDecide(args) : native.doEvaluate(args));
      receipt = decisionReceipt(input.provider, response);
      return { ...response, warnings: [] };
    },
  };
  try {
    const result = await decide({ model, ...input.request, maxRetries: 0, abortSignal: input.signal,
      telemetry: { isEnabled: false, recordInputs: false, recordOutputs: false } });
    const metadata = record(result.providerMetadata);
    const answers = Object.fromEntries(Object.entries(result.answers).map(([id, answer]) => {
      const confidence = input.provider === "openai" ? record(record(metadata.openai).confidence)[id]
        : record(record(record(metadata.openrouter).answers)[id]).confidence;
      return [id, { ...answer, ...(typeof confidence === "number" && confidence >= 0 && confidence <= 1 ? { confidence } : {}) }];
    }));
    return { answers, receipt };
  } catch (error) {
    // Never expose provider error messages/bodies; they may contain inputs or credentials.
    const name = error instanceof Error ? error.name : "";
    const status = record(error).statusCode;
    // SDKs can reject refusals or malformed answers before normalized usage.
    // Keep only validated accounting fields, even in this failure path.
    const data = rejectedResponseData(error);
    const rawUsage = record(data.usage);
    if (receipt.costStatus === "unpriced") {
      receipt = decisionReceipt(input.provider, { usage: { inputTokens: rawUsage.input_tokens, outputTokens: rawUsage.output_tokens },
        providerMetadata: { openrouter: { usage: { cost: rawUsage.cost } } },
        response: { id: data.id, headers: record(error).responseHeaders } });
    }
    const rawAnswers = Array.isArray(data.answers) ? data.answers : Object.values(record(data.answers));
    const refused = name.includes("Refusal") || record(data.error).type === "refusal" || rawAnswers.some(answer => record(answer).type === "refusal");
    const errorCode = input.signal.aborted ? "timeout" : refused ? "refused"
      : status === 401 || status === 403 ? "provider_auth_failed" : status === 429 ? "provider_rate_limited" : "provider_failed";
    // An explicit authentication/validation rejection occurs before model work.
    // Server errors and network failures remain unresolved: their charge is unknown.
    const noProviderWork = receipt.costStatus === "unpriced" && [400, 401, 403, 404, 422, 429].includes(Number(status));
    if (noProviderWork) receipt = { ...receipt, inputTokens: 0, outputTokens: 0, costCents: "0.0000000", costStatus: "estimated",
      pricingProvenance: { source: "unknown", evidence: `Provider rejected request before model work (HTTP ${status})` } };
    return { errorCode, receipt, noProviderWork };
  }
}
