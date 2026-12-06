import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
// Isolate the read projection from persistence and secret providers.
vi.mock("@paperclipai/shared", () => ({ readRunFailureCause: vi.fn(), withoutSqlStatementText: vi.fn() }));
vi.mock("@paperclipai/db", () => ({ heartbeatRuns: { contextSnapshot: {} } }));
vi.mock("../redaction.js", () => ({ REDACTED_EVENT_VALUE: "[REDACTED]" }));
vi.mock("../secrets/provider-registry.js", () => ({ getSecretProvider: vi.fn() }));
vi.mock("../services/credential-access-visibility.js", () => ({ credentialAccessConnectionNameSql: vi.fn() }));
import { redactRegisteredSecretValues } from "../services/run-secret-redaction.js";

// Ephemeral synthetic material only; never print it in diagnostics.
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();
const body = pem.split("\n").filter((line) => line && !line.startsWith("-----")).join("");
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString().trim();

describe("private identity material in historical run reads", () => {
  it.each([pem, JSON.stringify(pem).slice(1, -1), body])("scrubs unregistered private key representation %#", (value) => {
    expect(redactRegisteredSecretValues(`before ${value} after`, []) === "before [REDACTED] after").toBe(true);
  });
  it("redacts nested transcripts while preserving timestamps and stock private-field exclusions", () => {
    const at = new Date();
    const result = redactRegisteredSecretValues({
      at, events: [{ payload: { text: pem } }],
      paperclipSecretRedactions: [{ material: "synthetic-ciphertext" }],
      nativeControllerRecovery: {}, nativeTaskSessionPublication: {}, legacyProcessSettlement: {},
    }, []);
    expect(result).toEqual({ at, events: [{ payload: { text: "[REDACTED]" } }] });
    expect(result.at).toBe(at);
  });
  it("scrubs wrapped body fragments and escaped registered PEM values", () => {
    const wrapped = pem.replace(body, `${body.slice(0, 32)}\n${body.slice(32)}`);
    const fragment = wrapped.split("\n")[1];
    expect(redactRegisteredSecretValues(fragment, [wrapped]) === "[REDACTED]").toBe(true);
    expect(redactRegisteredSecretValues(JSON.stringify(wrapped).slice(1, -1), [wrapped]) === "[REDACTED]").toBe(true);
  });
  it.each(["RSA ", "EC ", "ENCRYPTED "])("scrubs %sPEM blocks without a registry", (kind) => {
    const value = `-----BEGIN ${kind}PRIVATE KEY-----\nsynthetic-material\n-----END ${kind}PRIVATE KEY-----`;
    expect(redactRegisteredSecretValues(value, [])).toBe("[REDACTED]");
  });
  it("preserves public keys and ordinary text, and retains registered value redaction", () => {
    expect(redactRegisteredSecretValues(publicPem, []) === publicPem).toBe(true);
    expect(redactRegisteredSecretValues("ordinary PRIVATE KEY words and abc", ["abc"])).toBe("ordinary PRIVATE KEY words and [REDACTED]");
  });
});
