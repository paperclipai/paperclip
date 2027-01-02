import { describe, expect, it } from "vitest";
import { isProviderInputLimitError, PROVIDER_INPUT_LIMIT_ERROR_CODE } from "./provider-input-limit.js";

describe("isProviderInputLimitError", () => {
  it("recognizes typed and provider input-limit diagnostics", () => {
    expect(isProviderInputLimitError(PROVIDER_INPUT_LIMIT_ERROR_CODE, null)).toBe(true);
    expect(
      isProviderInputLimitError(
        "acpx_turn_failed",
        "Invalid 'input': string too long. Expected at most 1048576 characters.",
      ),
    ).toBe(true);
    expect(isProviderInputLimitError("adapter_failed", "Prompt is too long")).toBe(true);
  });

  it("does not misclassify max-turns model summaries that quote input-limit phrases", () => {
    expect(
      isProviderInputLimitError(
        "claude_max_turns",
        "Claude run failed: subtype=error_max_turns: Prompt is too long",
      ),
    ).toBe(false);
    expect(
      isProviderInputLimitError(
        "max_turns_exhausted",
        "Invalid 'input': string too long. Expected at most 1048576 characters.",
      ),
    ).toBe(false);
    expect(
      isProviderInputLimitError(
        "claude_failed",
        "Claude run failed: subtype=error_max_turns: Discussed why prompt is too long in review.",
      ),
    ).toBe(false);
  });
});
