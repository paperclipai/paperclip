import { describe, expect, it } from "vitest";
import { redactEventPayload } from "../redaction.js";

describe("tool result artifact redaction", () => {
  it("keeps a large credential-bearing result parseable as JSON", () => {
    const value = { message: "Bearer abc", padding: "x".repeat(5000) };
    const text = JSON.stringify(redactEventPayload({ value })?.value);
    const parsed = JSON.parse(text);
    expect(parsed.message).not.toContain("abc");
    expect(parsed.padding).toHaveLength(5000);
  });
});
