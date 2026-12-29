import { describe, expect, it } from "vitest";
import {
  buildExternalSignInUrl,
  sanitizeExternalHttpUrl,
  sanitizeExternalSignOutTarget,
  sanitizeSameOriginRedirectPath,
  tenantSignInReturnPath,
} from "./sign-in-redirect";

describe("sign-in-redirect", () => {
  it.each([
    "https://my.paperclip.app/v1/stacks/team/entry-redirect",
    "https://my-staging.paperclip.app/v1/stacks/team/entry-redirect",
    "http://cloud.localhost:3200/v1/stacks/team/entry-redirect",
  ])("attaches returnTo to configured external sign-in URL %s", (entryBase) => {
    const url = new URL(buildExternalSignInUrl(entryBase, "/TEST/issues/TEST-1?tab=activity#comment")!);
    const expectedBase = new URL(entryBase);
    expect(url.origin).toBe(expectedBase.origin);
    expect(url.pathname).toBe("/v1/stacks/team/entry-redirect");
    expect(url.searchParams.get("returnTo")).toBe("/TEST/issues/TEST-1?tab=activity#comment");
  });

  it.each(["https://evil.test", "//evil.test", "/\\evil.test", "/\n/evil.test", "/auth?next=/auth", "/auth/", "/a/../auth"])(
    "rejects unsafe or recursive return targets: %j",
    (path) => {
      expect(tenantSignInReturnPath(path)).toBe("/");
    },
  );

  it.each(["/.//evil.test", "/a/..//evil.test", "/%2e%2e//evil.test", "/./\\evil.test"])(
    "rejects targets whose normalized path would leave the tenant: %j",
    (path) => {
      const result = tenantSignInReturnPath(path);
      expect(result).toBe("/");
      expect(new URL(result, "https://tenant.example.test").origin).toBe("https://tenant.example.test");
    },
  );

  it.each([
    ["/a/./b", "/a/b"],
    ["/a/../b?x=1#y", "/b?x=1#y"],
    ["/TEST/issues/TEST-1", "/TEST/issues/TEST-1"],
  ])("keeps normalized in-tenant targets: %j", (path, expected) => {
    expect(tenantSignInReturnPath(path)).toBe(expected);
  });

  it("never sends a normalized off-tenant target to external sign-in", () => {
    const url = new URL(buildExternalSignInUrl("https://host.example.test/entry", "/.//evil.test")!);
    expect(url.searchParams.get("returnTo")).toBe("/");
  });

  it("refuses missing or non-web schemes for external URLs", () => {
    expect(buildExternalSignInUrl(null, "/")).toBeNull();
    expect(buildExternalSignInUrl(undefined, "/")).toBeNull();
    expect(buildExternalSignInUrl("javascript:alert(1)", "/")).toBeNull();
    expect(sanitizeExternalHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeExternalHttpUrl("file:///etc")).toBeNull();
    expect(sanitizeExternalHttpUrl("https://app.paperclip.app/stacks/new")).toBe("https://app.paperclip.app/stacks/new");
  });

  it("sanitizes same-origin and external sign-out targets", () => {
    expect(sanitizeSameOriginRedirectPath("/cloud/logout")).toBe("/cloud/logout");
    expect(sanitizeSameOriginRedirectPath("//evil.test/logout")).toBeNull();
    expect(sanitizeSameOriginRedirectPath("https://evil.test/logout")).toBeNull();
    expect(sanitizeExternalSignOutTarget("/cloud/logout")).toBe("/cloud/logout");
    expect(sanitizeExternalSignOutTarget("https://auth.example.test/logout")).toBe("https://auth.example.test/logout");
    expect(sanitizeExternalSignOutTarget("javascript:alert(1)")).toBeNull();
  });
});
