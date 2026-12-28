import { describe, expect, it } from "vitest";
import { emailSendSchema } from "./email.js";

const base = {
  endpointId: "00000000-0000-4000-8000-000000000001",
  parentIssueId: "00000000-0000-4000-8000-000000000002",
  to: ["recipient@example.test"],
  subject: "Report",
  text: "Open the report: https://example.test/report",
  idempotencyKey: "00000000-0000-4000-8000-000000000003",
};

describe("email send validation", () => {
  it("accepts an optional HTML body next to the required text body", () => {
    const html = '<p>Open the <a href="https://example.test/report">report</a>.</p>';
    expect(emailSendSchema.parse({ ...base, html }).html).toBe(html);
  });

  it("keeps the HTML body optional", () => {
    expect(emailSendSchema.parse(base)).not.toHaveProperty("html");
  });

  it("still requires the text body when an HTML body is present", () => {
    expect(emailSendSchema.safeParse({ ...base, text: undefined, html: "<p>Hi</p>" }).success).toBe(false);
  });

  it("rejects an empty HTML body and unknown fields", () => {
    expect(emailSendSchema.safeParse({ ...base, html: "  " }).success).toBe(false);
    expect(emailSendSchema.safeParse({ ...base, markdown: "Hi" }).success).toBe(false);
  });
});
