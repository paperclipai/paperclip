export const PROVIDER_INPUT_LIMIT_ERROR_CODE = "provider_input_limit_exceeded";

const NON_INPUT_LIMIT_ERROR_CODES = new Set(["max_turns_exhausted", "claude_max_turns"]);

export function isProviderInputLimitError(code: string | null | undefined, message: string | null | undefined): boolean {
  if (code === PROVIDER_INPUT_LIMIT_ERROR_CODE) return true;
  if (code && NON_INPUT_LIMIT_ERROR_CODES.has(code)) return false;
  if (/(?:^|[:\s])subtype=error_max_turns\b/i.test(message ?? "")) return false;
  return /\b(?:prompt|input) (?:is )?too (?:long|large)\b|\binvalid ['"][^'"\r\n]*\binput\b[^'"\r\n]*['"]:\s*string too long\b/i
    .test(message ?? "");
}
