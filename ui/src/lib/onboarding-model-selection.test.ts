import { describe, expect, it, vi } from "vitest";
import type { AdapterEnvironmentTestResult } from "@paperclipai/shared";
import { selectOnboardingModel } from "./onboarding-model-selection";

const pass: AdapterEnvironmentTestResult = { adapterType: "paperclip_runner", status: "pass", testedAt: "2099-01-01",
  checks: [{ code: "runner_hello_probe_passed", level: "info", message: "Verified" }] };
const failed = (reason: string): AdapterEnvironmentTestResult => ({ ...pass, status: "fail",
  checks: [{ code: `runner_hello_probe_${reason}`, level: "error", message: "Refused" }] });
const input = () => ({ candidates: ["preferred", "compatible"], signal: new AbortController().signal, isCurrent: () => true });

describe("automatic onboarding model selection", () => {
  it("verifies the preferred model using the chosen account and stops after success", async () => {
    const probe = vi.fn().mockResolvedValue(pass);
    await expect(selectOnboardingModel({ ...input(), probe })).resolves.toEqual({ model: "preferred", result: pass });
    expect(probe.mock.calls).toEqual([["preferred"]]);
  });
  it("uses the next deployment preference only after an explicit model refusal", async () => {
    const probe = vi.fn().mockResolvedValueOnce(failed("model_unavailable")).mockResolvedValueOnce(pass);
    await expect(selectOnboardingModel({ ...input(), probe })).resolves.toEqual({ model: "compatible", result: pass });
    expect(probe.mock.calls).toEqual([["preferred"], ["compatible"]]);
  });
  it.each(["quota_exhausted", "rate_limit", "auth_required", "permission", "failed", "timeout"])("does not try more models for %s", async reason => {
    const result = failed(reason);
    const probe = vi.fn().mockResolvedValue(result);
    await expect(selectOnboardingModel({ ...input(), probe })).resolves.toEqual({ model: "preferred", result });
    expect(probe).toHaveBeenCalledOnce();
  });
  it("does not hide a runtime error accompanying a model refusal", async () => {
    const result = failed("model_unavailable");
    result.checks.push({ code: "cleanup_unconfirmed", level: "error", message: "Cleanup pending" });
    const probe = vi.fn().mockResolvedValue(result);
    await selectOnboardingModel({ ...input(), probe });
    expect(probe).toHaveBeenCalledOnce();
  });
  it("preserves explicit saved models and the normal default when no policy is set", async () => {
    const probe = vi.fn().mockResolvedValue(failed("model_unavailable"));
    await selectOnboardingModel({ ...input(), explicitModel: "saved", probe });
    expect(probe.mock.calls).toEqual([["saved"]]);
    probe.mockClear();
    await selectOnboardingModel({ ...input(), candidates: undefined, probe });
    expect(probe.mock.calls).toEqual([[""]]);
  });
  it("bounds attempts and returns the final denial for subscription recovery", async () => {
    const result = failed("model_unavailable");
    const probe = vi.fn().mockResolvedValue(result);
    await expect(selectOnboardingModel({ ...input(), candidates: ["one", "two", "three", "four"], probe }))
      .resolves.toEqual({ model: "three", result });
    expect(probe).toHaveBeenCalledTimes(3);
  });
  it("discards late results when the subscription/provider changes", async () => {
    let current = true;
    const probe = vi.fn(async () => { current = false; return failed("model_unavailable"); });
    await expect(selectOnboardingModel({ ...input(), isCurrent: () => current, probe })).resolves.toBeNull();
    expect(probe).toHaveBeenCalledOnce();
  });
  it("does not start another model after the shared connection deadline", async () => {
    const controller = new AbortController();
    const probe = vi.fn(async () => { controller.abort(); return failed("model_unavailable"); });
    await expect(selectOnboardingModel({ ...input(), signal: controller.signal, probe })).rejects.toThrow();
    expect(probe).toHaveBeenCalledOnce();
  });
});
