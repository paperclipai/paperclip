import { describe, expect, it } from "vitest";
import { AntigravityRpcError, isAntigravityAuthRequired } from "./antigravity-acp-connection.js";

const rpcError = (code: number, message: string) => new AntigravityRpcError("session/new", { code, message });

describe("isAntigravityAuthRequired", () => {
  it("treats the ACP auth_required code and authentication messages as a sign-in failure", () => {
    expect(isAntigravityAuthRequired(rpcError(-32000, "Internal error"))).toBe(true);
    expect(isAntigravityAuthRequired(rpcError(-32603, "Authentication required"))).toBe(true);
    expect(isAntigravityAuthRequired(rpcError(-32603, "OAuth token expired"))).toBe(true);
    expect(isAntigravityAuthRequired(rpcError(-32603, "401 Unauthorized"))).toBe(true);
    expect(isAntigravityAuthRequired(rpcError(-32603, "missing authorization header"))).toBe(true);
  });

  it("does not treat a certificate authority error as a sign-in failure", () => {
    expect(isAntigravityAuthRequired(rpcError(-32603, "x509: certificate signed by unknown authority"))).toBe(false);
    expect(isAntigravityAuthRequired(rpcError(-32603, "tls: failed to verify certificate: x509: certificate signed by unknown authority"))).toBe(false);
  });

  it("ignores errors that are not Antigravity RPC errors", () => {
    expect(isAntigravityAuthRequired(new Error("Authentication required"))).toBe(false);
    expect(isAntigravityAuthRequired(undefined)).toBe(false);
  });
});
