import { describe, expect, it } from "vitest";
import { collectFireWebhookMetadata } from "./webhook-delivery-metadata.js";

describe("collectFireWebhookMetadata", () => {
  it("extracts whitelisted top-level keys", () => {
    expect(collectFireWebhookMetadata({
      relay: "github", repo: "acme/app", ghEvent: "push", action: "opened",
      pr: 12, branch: "main", sender: "octocat", headSha: "abc123", ts: 1700000000, reviewState: "approved",
      secret: "SHOULD_NOT_APPEAR", nested: { a: 1 },
    })).toEqual({
      relay: "github", repo: "acme/app", ghEvent: "push", action: "opened",
      pr: "12", branch: "main", sender: "octocat", headSha: "abc123", ts: "1700000000", reviewState: "approved",
    });
  });

  it("falls back through the path list, first match wins", () => {
    expect(collectFireWebhookMetadata({ repository: { full_name: "acme/fall" }, event: "issues" }))
      .toEqual({ repo: "acme/fall", ghEvent: "issues" });
    expect(collectFireWebhookMetadata({ pull_request: { number: 7 }, number: 3 }))
      .toEqual({ pr: "3" });
    expect(collectFireWebhookMetadata({ review: { state: "changes_requested" } }))
      .toEqual({ reviewState: "changes_requested" });
    expect(collectFireWebhookMetadata({ state: "failed" })).toEqual({ reviewState: "failed" });
  });

  it("drops non-scalar values and unknown keys", () => {
    expect(collectFireWebhookMetadata({ repo: { full_name: "x" }, event: ["push"], action: null }))
      .toEqual({});
  });

  it("truncates values to 128 characters", () => {
    const long = "x".repeat(500);
    const out = collectFireWebhookMetadata({ sender: long });
    expect(out.sender).toHaveLength(128);
  });

  it("returns an empty object for non-object payloads", () => {
    expect(collectFireWebhookMetadata(null)).toEqual({});
    expect(collectFireWebhookMetadata(undefined)).toEqual({});
    // Runtime guard covers non-object inputs; the casts keep the layer typecheck
    // strict while still exercising those guard branches.
    expect(collectFireWebhookMetadata([1, 2] as unknown as Record<string, unknown>)).toEqual({});
    expect(collectFireWebhookMetadata("webhook" as unknown as Record<string, unknown>)).toEqual({});
    expect(collectFireWebhookMetadata({})).toEqual({});
  });
});
