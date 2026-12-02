import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { PaperclipCloudConnectorError } from "./paperclip-cloud-connector.js";
import { managedCallbackFailureDiagnostic, withManagedCallbackDiagnostic } from "./managed-callback-diagnostic.js";

// These tests use the real connector error type, with no enrollment or network I/O.
vi.mock("./paperclip-cloud-connector-enrollment.js", () => ({}));

describe("managed callback diagnostics", () => {
  it("emits only closed fields while retaining the original callback failure", async () => {
    const secret = "fixture-only-private-value\nhttps://example.invalid/callback?state=private";
    const error = new PaperclipCloudConnectorError(secret, "CONNECTOR_UNAVAILABLE", 503, 42, secret);
    Object.assign(error, { credentials: { accessToken: secret }, cause: new Error(secret) });
    const report = vi.fn();
    await expect(withManagedCallbackDiagnostic(async () => { throw error; }, () => "claim", report)).rejects.toBe(error);
    expect(report).toHaveBeenCalledExactlyOnceWith({ event: "managed_connector_callback_failed", stage: "claim", code: "CONNECTOR_UNAVAILABLE", status: 503 });
    expect(JSON.stringify(report.mock.calls)).not.toContain(secret);
  });
  it("drops unknown messages, codes and statuses", () => {
    for (const error of [new Error("fixture-secret"), new HttpError(700, "fixture-secret", { code: "fixture-secret" }), { status: 401, code: "oauth_authorization_denied" }]) {
      expect(managedCallbackFailureDiagnostic("provider_response", error)).toEqual({ event: "managed_connector_callback_failed", stage: "provider_response", code: "unclassified" });
    }
    expect(managedCallbackFailureDiagnostic("fixture-secret" as never, new Error())).toHaveProperty("stage", "result");
    expect(managedCallbackFailureDiagnostic("offline_access", new HttpError(422, "private", { code: "oauth_refresh_missing", token: "private" }))).toEqual({ event: "managed_connector_callback_failed", stage: "offline_access", code: "oauth_refresh_missing", status: 422 });
  });
  it("does not change success or let the report sink replace a failure", async () => {
    const report = vi.fn();
    await expect(withManagedCallbackDiagnostic(async () => 7, () => "result", report)).resolves.toBe(7);
    expect(report).not.toHaveBeenCalled();
    const error = new Error("original");
    await expect(withManagedCallbackDiagnostic(async () => { throw error; }, () => "claim", () => { throw new Error("sink"); })).rejects.toBe(error);
  });
});
