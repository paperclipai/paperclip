import { describe, expect, it } from "vitest";
import { collectRunFailureSecretValues, redactRunFailureSecretValues } from "../run-failure-diagnostics.js";

describe("run failure short secret redaction", () => {
  it("redacts one- and two-character private values as whole tokens, not inside other text", () => {
    const values = collectRunFailureSecretValues({ CUSTOM_BINDING: "1", OTHER_BINDING: "0", SHORT_PIN: "42" });
    expect(new Set(values)).toEqual(new Set(["1", "0", "42"]));
    const result = redactRunFailureSecretValues({
      finishedAt: "2026-12-29T21:45:56.296Z",
      frame: "chunk-GI4LB2UP.mjs:57097:19",
      text: "pin 42 and code 1 and flag 0; 1420 stays",
    }, values);
    expect(result).toEqual({
      finishedAt: "2026-12-29T21:45:56.296Z",
      frame: "chunk-GI4LB2UP.mjs:57097:19",
      text: "pin ***REDACTED*** and code ***REDACTED*** and flag ***REDACTED***; 1420 stays",
    });
  });

  it("keeps redacting three-character private values inside other text", () => {
    expect(redactRunFailureSecretValues("key k9Q and xk9Qy", ["k9Q"]))
      .toBe("key ***REDACTED*** and x***REDACTED***y");
  });
});
