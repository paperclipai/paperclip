import { describe, expect, it } from "vitest";
import { resolveKnownAppSlugHref } from "./AppSlugRedirect";

describe("resolveKnownAppSlugHref", () => {
  it("redirects known app slugs like hubspot, slackbot, and slack to their gallery page", () => {
    expect(resolveKnownAppSlugHref("hubspot")).toBe("/apps/plugin/gallery%3Ahubspot");
    expect(resolveKnownAppSlugHref("HubSpot")).toBe("/apps/plugin/gallery%3Ahubspot");
    expect(resolveKnownAppSlugHref("slackbot")).toBe("/apps/plugin/gallery%3Aslackbot");
    expect(resolveKnownAppSlugHref("slack")).toBe("/apps/plugin/gallery%3Aslack");
  });

  it("returns null for connection UUIDs and unknown slugs", () => {
    expect(resolveKnownAppSlugHref("123e4567-e89b-12d3-a456-426614174000")).toBeNull();
    expect(resolveKnownAppSlugHref("definitely-not-a-real-app-slug")).toBeNull();
    expect(resolveKnownAppSlugHref(undefined)).toBeNull();
    expect(resolveKnownAppSlugHref("")).toBeNull();
  });
});
