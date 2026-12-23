export const PROVIDER_INPUT_LIMIT_ERROR_CODE = "provider_input_limit_exceeded";

export function isProviderInputLimitError(code: string | null | undefined, message: string | null | undefined): boolean {
  if (code === PROVIDER_INPUT_LIMIT_ERROR_CODE) return true;
  return /\b(?:prompt|input) (?:is )?too (?:long|large)\b|\binvalid ['"][^'"\r\n]*\binput\b[^'"\r\n]*['"]:\s*string too long\b/i
    .test(message ?? "");
}
