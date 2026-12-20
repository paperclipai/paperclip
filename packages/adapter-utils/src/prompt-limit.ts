export interface PromptLimit {
  provider: string;
  maxChars: number;
}

export class ProviderInputTooLargeError extends Error {
  readonly errorCode = "provider_input_too_large";
  readonly errorFamily = "configuration";
  readonly errorMeta: { actualChars: number; maxChars: number };

  constructor(actualChars: number, { provider, maxChars }: PromptLimit) {
    const excess = actualChars - maxChars;
    super(`${provider} input is too large (${actualChars} characters, limit ${maxChars}). `
      + `Shorten the instructions or task context by at least ${excess} character${excess === 1 ? "" : "s"} before retrying. `
      + "For a long discussion, start a new task with a summary and a link to the original.");
    this.errorMeta = { actualChars, maxChars };
  }
}

export function assertPromptFits(prompt: string, limit: PromptLimit): void {
  if (prompt.length <= limit.maxChars) return;
  let chars = 0;
  for (const _char of prompt) chars++;
  if (chars > limit.maxChars) throw new ProviderInputTooLargeError(chars, limit);
}

const INPUT_SIZE_CODES = new Set([
  "provider_input_too_large", "input_too_large", "request_too_large", "prompt_too_long", "context_length_exceeded",
]);

export function isInputSizeCode(code: unknown): boolean {
  return typeof code === "string" && INPUT_SIZE_CODES.has(code.toLowerCase());
}

function isInputSizeMessage(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const message = text.trim();
  return /^(?:prompt (?:is )?too long|(?:request|input) (?:is )?too large)[.!]?$/i.test(message)
    || /^prompt is too long(?:: \d[\d,]* tokens? > [\d,]+ maximum| · the request is ~?\d[\d,]* tokens)/i.test(message)
    || /^request too large \(max \d+\s*(?:KB|MB|GB)\)/i.test(message);
}

export function isBarePromptLimit(value: unknown): boolean {
  return typeof value === "string" && /^prompt is too long[.!]?$/i.test(value.trim());
}

/** Only inspect terminal provider errors, never the transcript, tool output or request text. */
export function isInputSizeFailure(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim().replace(/^API Error:\s*(?:400|413)\s+/i, "");
  if (isInputSizeCode(text) || isInputSizeMessage(text)) return true;
  if (!text.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(text);
    const error = parsed?.error ?? parsed;
    return isInputSizeCode(error?.type) || isInputSizeCode(error?.code) || isInputSizeMessage(error?.message);
  } catch {
    return false;
  }
}
