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
