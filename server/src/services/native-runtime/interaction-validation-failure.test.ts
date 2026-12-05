import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createIssueThreadInteractionSchema } from "@paperclipai/shared";
import { interactionValidationFailure } from "./interaction-validation-failure.js";

describe("interaction validation diagnostics", () => {
  it("keeps repair guidance but removes submitted keys, enum values and custom messages", () => {
    const secret = "fixture-only-private-value";
    const schema = z.object({ title: z.string().max(4), payload: z.record(z.string(), z.enum([secret])), summary: z.string().refine(() => false, secret) }).strict();
    const parsed = schema.safeParse({ title: "too long", payload: { [secret]: "bad" }, summary: secret, [secret]: secret });
    if (parsed.success) throw new Error("expected validation failure");
    const result = interactionValidationFailure(parsed.error.issues);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.error.details).toContainEqual({ path: ["title"], code: "too_big", message: "Must contain at most 4 characters." });
    expect(result.error.details).toContainEqual({ path: ["payload", "[field]"], code: "invalid_value", message: "Invalid value." });
    expect(result.execution.disposition).toBe("not_started");
  });
  it("accepts issues from the real interaction schema without reflecting rejected content", () => {
    const parsed = createIssueThreadInteractionSchema.safeParse({ kind: "request_confirmation", payload: { version: 1, prompt: "x" }, title: "x".repeat(20000), continuationPolicy: "fixture-only-private-value" });
    if (parsed.success) throw new Error("expected validation failure");
    const result = interactionValidationFailure(parsed.error.issues);
    expect(result.error.code).toBe("schema_validation_failed");
    expect(JSON.stringify(result)).not.toContain("fixture-only-private-value");
    expect(JSON.stringify(result)).not.toContain("x".repeat(100));
  });
  it("bounds diagnostic work and masks unknown deep path names", () => {
    const parsed = z.string().safeParse(null);
    if (parsed.success) throw new Error("expected validation failure");
    const issue = { ...parsed.error.issues[0], path: Array(100).fill("fixture-private-field") };
    const result = interactionValidationFailure(Array(100).fill(issue));
    expect(result.error.details).toHaveLength(30);
    expect(result.error.details[0].path).toEqual(Array(12).fill("[field]"));
  });
});
