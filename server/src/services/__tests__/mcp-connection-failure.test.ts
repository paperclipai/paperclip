import { describe, expect, it } from "vitest";
import { HttpError } from "../../errors.js";
import { isExpectedMcpConnectionFailure, mcpConnectionFailureReason, mcpDiscoveryHttpFailure, retainMcpConnectionFailure, withMcpConnectionFailure } from "../mcp-connection-failure.js";
import { assertPublicRemoteHttpEndpoint } from "../remote-http-endpoint-guard.js";
import { classifyRemoteConnectionError, markRemoteConnectionFailure, readRemoteConnectionFailure, recordRemoteConnectionAttempts } from "../remote-connection-failure.js";

describe("MCP outbound failure provenance", () => {
  it("lets an unknown address override existing MCP and owned-timeout receipts on the final error", async () => {
    const last = markRemoteConnectionFailure(Object.assign(new HttpError(502, "last address timed out"), { code: "ETIMEDOUT" }), "connection_timeout");
    await expect(withMcpConnectionFailure(async () => { throw last; })).rejects.toBe(last);
    expect(isExpectedMcpConnectionFailure(last)).toBe(true);
    expect(isExpectedMcpConnectionFailure(retainMcpConnectionFailure(last, new HttpError(502, last.message)))).toBe(true);
    const unknown = Object.assign(new Error("first address exhausted file descriptors"), { code: "EMFILE" });
    expect(recordRemoteConnectionAttempts(last, [unknown, last])).toBe(last);
    expect(readRemoteConnectionFailure(last)).toBeNull();
    expect(classifyRemoteConnectionError(last)).toBeNull();
    expect(classifyRemoteConnectionError(new TypeError("wrapped", { cause: last }))).toBeNull();
    expect(isExpectedMcpConnectionFailure(last)).toBe(false);
    expect(isExpectedMcpConnectionFailure(retainMcpConnectionFailure(last, new HttpError(502, last.message)))).toBe(false);
    await expect(withMcpConnectionFailure(async () => { throw last; })).rejects.toBe(last);
    expect(isExpectedMcpConnectionFailure(retainMcpConnectionFailure(last, new HttpError(502, last.message)))).toBe(false);
  });

  it.each([
    "ECONNREFUSED", "ENOTFOUND", "ENODATA", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
    "ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID",
    "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID",
  ])("recognizes the structured transport failure %s without changing the thrown error", async (code) => {
    const original = new TypeError("request failed", { cause: { code } });
    await expect(withMcpConnectionFailure(async () => { throw original; })).rejects.toBe(original);
    const wrapped = retainMcpConnectionFailure(original, new HttpError(502, original.message));
    expect(isExpectedMcpConnectionFailure(wrapped)).toBe(true);
    expect(Object.keys(original)).not.toContain("connectionFailure");
  });

  it.each([
    new TypeError("ECONNREFUSED"),
    new DOMException("request expired", "TimeoutError"),
    Object.assign(new Error("cancelled", { cause: { code: "ECONNRESET" } }), { name: "AbortError" }),
    Object.assign(new Error("too many files"), { code: "EMFILE" }),
    new TypeError("request failed", { cause: { code: "toString" } }),
    new TypeError("request failed", { cause: { code: "ECONNRESET", errors: [] } }),
    new TypeError("request failed", { cause: { errors: [{ code: "ECONNRESET" }, { code: "ERR_INTERNAL_ASSERTION" }] } }),
  ])("keeps unknown, local, cancellation, and mixed failures visible: %s", async (original) => {
    await expect(withMcpConnectionFailure(async () => { throw original; })).rejects.toBe(original);
    expect(isExpectedMcpConnectionFailure(retainMcpConnectionFailure(original, new HttpError(502, original.message))))
      .toBe(false);
  });

  it.each([
    [401, "authentication_failed"], [403, "authentication_failed"], [404, "endpoint_not_found"],
    [405, "endpoint_not_found"], [429, "rate_limited"], [503, "remote_unavailable"],
  ])("classifies a remote HTTP %i response as %s across health-check wrapping", (status, reason) => {
    const original = mcpDiscoveryHttpFailure(new Response(null, { status }), `Remote app returned HTTP ${status}`);
    expect(original.details).toEqual({ code: "mcp_remote_http_error", status });
    expect(mcpConnectionFailureReason(original)).toBe(reason);
    const wrapped = retainMcpConnectionFailure(original, new HttpError(502, original.message));
    expect(isExpectedMcpConnectionFailure(wrapped)).toBe(true);
  });

  it.each([400, 406, 409, 415, 422])("keeps an unexplained remote HTTP %i response reportable", (status) => {
    const original = mcpDiscoveryHttpFailure(new Response(null, { status }), `Remote app returned HTTP ${status}`);
    expect(mcpConnectionFailureReason(original)).toBeNull();
    expect(isExpectedMcpConnectionFailure(retainMcpConnectionFailure(original, new HttpError(502, original.message)))).toBe(false);
  });

  it("does not carry provenance onto a subsequent independent error", async () => {
    const transport = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    await expect(withMcpConnectionFailure(async () => { throw transport; })).rejects.toBe(transport);
    const persistence = new Error("database write failed", { cause: transport });
    expect(isExpectedMcpConnectionFailure(retainMcpConnectionFailure(persistence, new HttpError(502, persistence.message))))
      .toBe(false);
  });

  it.each(["known DNS", "DNS deadline", "unknown lookup"])("retains only producer-proven %s across discovery wrapping", async (kind) => {
    const original = await assertPublicRemoteHttpEndpoint(new URL("https://missing.example.test/mcp"), {
      dnsTimeoutMs: 1,
      lookup: async () => {
        if (kind === "known DNS") throw Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" });
        if (kind === "unknown lookup") throw new TypeError("lookup implementation failed");
        return new Promise(() => {});
      },
    }, (message, code) => new HttpError(400, message, { code })).catch((error) => error);
    expect(original).toBeInstanceOf(HttpError);
    const wrapped = retainMcpConnectionFailure(original, new HttpError(502, original.message));
    expect(isExpectedMcpConnectionFailure(wrapped)).toBe(kind !== "unknown lookup");
    const unrelated = new Error("database failed", { cause: original });
    expect(isExpectedMcpConnectionFailure(retainMcpConnectionFailure(unrelated, new HttpError(502, unrelated.message))))
      .toBe(false);
  });
});
