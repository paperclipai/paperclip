import { describe, expect, it } from "vitest";
import { unprocessable } from "../errors.js";
import { RepositoryCatalogUnavailableError } from "../services/repository-catalog-unavailable-error.js";
import {
  createGitHubRepositoryCatalogTransportFailure,
  readGitHubCatalogFailureCode,
  readGitHubRepositoryCatalogFailure,
  readGitHubRepositoryCatalogTransportFailure,
} from "../services/tool-access/github-repository-catalog-failure.js";

describe("GitHub repository discovery failure", () => {
  const now = Date.UTC(2026, 0, 1);
  it.each([401, 403, 404, 422])("keeps HTTP%s authorization failures terminal", status => {
    expect(readGitHubRepositoryCatalogFailure(new Response(null, { status }), now)).toBeNull();
  });
  it.each([408, 425, 429, 500, 502, 503, 504])("recognizes HTTP%s availability without exposing provider content", status => {
    expect(readGitHubRepositoryCatalogFailure(new Response("private provider detail", { status }), now))
      .toMatchObject({ code: "repository_catalog_unavailable", retryAt: undefined, failureCode: `http_${status}` });
  });
  it("recognizes secondary rate limits without treating permission denials as temporary", () => {
    const failure = readGitHubRepositoryCatalogFailure(new Response(null, { status: 403,
      headers: { "retry-after": "60", "x-ratelimit-remaining": "42" } }), now);
    expect(failure?.retryAt).toBe(now + 60_000);
    expect(failure?.failureCode).toBe("http_403_rate_limit");
    expect(readGitHubRepositoryCatalogFailure(new Response(null, { status: 403,
      headers: { "retry-after": "invalid", "x-ratelimit-remaining": "42" } }), now)).toBeNull();
  });
  it("respects both exhausted quota deadlines", () => {
    const response = new Response(null, { status: 403, headers: {
      "x-ratelimit-remaining": "0", "retry-after": "5", "x-ratelimit-reset": String((now + 60_000) / 1000),
    } });
    const failure = readGitHubRepositoryCatalogFailure(response, now);
    expect(failure?.retryAt).toBe(now + 60_000);
    expect(failure?.failureCode).toBe("http_403_rate_limit");
  });
  it("bounds the provider deadline and ignores malformed reset headers", () => {
    expect(readGitHubRepositoryCatalogFailure(new Response(null, { status: 429,
      headers: { "retry-after": "999999999" } }), now)?.retryAt).toBe(now + 24 * 3600_000);
    expect(readGitHubRepositoryCatalogFailure(new Response(null, { status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "not-a-date" } }), now)?.retryAt).toBeUndefined();
  });
  it("classifies transient transport errors without leaking secrets", () => {
    expect(readGitHubRepositoryCatalogTransportFailure(new TypeError("fetch failed ghp_secret")))
      .toMatchObject({ code: "repository_catalog_unavailable", failureCode: "fetch_failed", retryAt: undefined });
    const timeout = new DOMException("timed out ghp_secret", "TimeoutError");
    expect(readGitHubRepositoryCatalogTransportFailure(timeout))
      .toMatchObject({ code: "repository_catalog_unavailable", failureCode: "timeout" });
    const abort = new DOMException("aborted ghp_secret", "AbortError");
    expect(readGitHubRepositoryCatalogTransportFailure(abort))
      .toMatchObject({ code: "repository_catalog_unavailable", failureCode: "abort" });
    const wrapped = new TypeError("fetch failed", {
      cause: Object.assign(new Error("reset ghp_secret"), { code: "ECONNRESET" }),
    });
    expect(readGitHubRepositoryCatalogTransportFailure(wrapped))
      .toMatchObject({ code: "repository_catalog_unavailable", failureCode: "ECONNRESET" });
    const dns = Object.assign(new Error("lookup ghp_secret"), { code: "ENOTFOUND" });
    expect(readGitHubRepositoryCatalogTransportFailure(dns))
      .toMatchObject({ code: "repository_catalog_unavailable", failureCode: "ENOTFOUND" });
    const deep = { cause: { cause: { cause: { cause: Object.assign(new Error("too deep"), { code: "ECONNRESET" }) } } } };
    expect(readGitHubRepositoryCatalogTransportFailure(deep)).toBeNull();
  });
  it("excludes HttpError and non-fetch TypeError from transport classification", () => {
    const httpErr = unprocessable("bad request", { code: "oauth_reauthorization_required" });
    httpErr.cause = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    expect(readGitHubRepositoryCatalogTransportFailure(httpErr)).toBeNull();
    const wrappedHttp = new TypeError("fetch failed", { cause: httpErr });
    expect(readGitHubRepositoryCatalogTransportFailure(wrappedHttp)).toBeNull();
    expect(readGitHubRepositoryCatalogTransportFailure(new TypeError("Cannot read properties of undefined"))).toBeNull();
  });
  it("wraps unknown transport failures with a safe code", () => {
    const secretErr = new Error("Bearer ghp_supersecret");
    const wrapped = createGitHubRepositoryCatalogTransportFailure(secretErr);
    expect(wrapped).toBeInstanceOf(RepositoryCatalogUnavailableError);
    expect(wrapped.failureCode).toBe("network_error");
    expect(wrapped.message).not.toContain("ghp_supersecret");
    const typeWrapped = createGitHubRepositoryCatalogTransportFailure(new TypeError("unexpected ghp_secret"));
    expect(typeWrapped.failureCode).toBe("network_error");
    const socketErr = Object.assign(new Error("ghp_secret"), { code: "EPIPE" });
    expect(createGitHubRepositoryCatalogTransportFailure(socketErr).failureCode).toBe("EPIPE");
    const customCodeErr = Object.assign(new Error("ghp_secret"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    expect(createGitHubRepositoryCatalogTransportFailure(customCodeErr).failureCode).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
  });
  it("reads safe catalog failure codes across all error branches without leaking secrets", () => {
    expect(readGitHubCatalogFailureCode(new RepositoryCatalogUnavailableError(undefined, "http_503"))).toBe("http_503");
    expect(readGitHubCatalogFailureCode(new RepositoryCatalogUnavailableError())).toBe("repository_catalog_unavailable");
    expect(readGitHubCatalogFailureCode(new TypeError("fetch failed ghp_secret"))).toBe("fetch_failed");
    expect(readGitHubCatalogFailureCode(unprocessable("msg ghp_secret", { code: "oauth_reauthorization_required" })))
      .toBe("oauth_reauthorization_required");
    expect(readGitHubCatalogFailureCode(unprocessable("msg ghp_secret", { code: "ghp_SUPERSECRET!" })))
      .toBe("http_422");
    expect(readGitHubCatalogFailureCode(unprocessable("msg ghp_secret"))).toBe("http_422");
    expect(readGitHubCatalogFailureCode({ cause: Object.assign(new Error("ghp_secret"), { code: "ERR_SSL_BAD" }) }))
      .toBe("ERR_SSL_BAD");
    expect(readGitHubCatalogFailureCode(Object.assign(new Error("ghp_secret"), { code: "ghp_secret_value" })))
      .toBe("unknown_error");
    expect(readGitHubCatalogFailureCode(new TypeError("bad property ghp_secret"))).toBe("type_error");
    expect(readGitHubCatalogFailureCode(new SyntaxError("unexpected token ghp_secret"))).toBe("syntax_error");
    expect(readGitHubCatalogFailureCode(new Error("Bearer ghp_secret"))).toBe("unknown_error");
    expect(readGitHubCatalogFailureCode("ghp_secret")).toBe("unknown_error");
  });
});
