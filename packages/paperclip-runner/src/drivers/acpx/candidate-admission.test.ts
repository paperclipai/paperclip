import { afterEach, describe, expect, it, vi } from "vitest";
import { KIMI_DISTRIBUTION_CLOSURE_SHA256 } from "./kimi-closure-pins.js";
import { ANTIGRAVITY_DISTRIBUTION_PINS } from "./generated-profiles.js";
import { assertAcpxProfileReleased, resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import { assertAcpxExecutionAdmission, bindAcpxCandidateAdmission, isAntigravityNativeTarget, parseAcpxCandidateAdmission, parseAcpxCandidateStartupAdmission, type AcpxCandidateAdmission } from "./candidate-admission.js";
import historicalKimi from "../../../test/fixtures/kimi-profile-v16-identity.json" with { type: "json" };
import { verifyAcpxProfileInstallation } from "./profile-installation.js";
import { AcpxRuntimeHost } from "./runtime-host.js";
import * as integrity from "./installation-integrity.js";

vi.mock("./installation-integrity.js", async importOriginal => ({
  ...await importOriginal<typeof import("./installation-integrity.js")>(),
  verifyNativeAcpxInstallation: vi.fn(),
}));
afterEach(() => vi.restoreAllMocks());

const now = 1_800_000_000_000;
const expected = { companyId: "company-candidate", agent: "antigravity", model: "gemini-3.8-flash-low" };
const candidate = (): AcpxCandidateAdmission => ({ schema: "paperclip.acpx-candidate-admission.v1", ...expected, agent: "antigravity",
  profileDigest: resolveQualifiedAcpxProfile("antigravity", expected.model).commandDigest,
  nativeClosureDigest: `sha256:${ANTIGRAVITY_DISTRIBUTION_PINS["darwin-arm64"].closureSha256}`,
  platform: "darwin", architecture: "arm64", expiresAt: now + 60_000 });

describe("released Antigravity admission rejects candidate grants", () => {
  it("admits released Antigravity without candidate authority and rejects every candidate grant", () => {
    const profile = resolveQualifiedAcpxProfile("antigravity", expected.model);
    expect(profile.agentProfileVersion).toBe(3);
    expect(profile.qualificationStatus).toBeUndefined();
    expect(() => assertAcpxProfileReleased("antigravity")).not.toThrow();
    expect(() => assertAcpxExecutionAdmission(profile)).not.toThrow();
    expect(() => parseAcpxCandidateAdmission(candidate(), expected, now))
      .toThrow(expect.objectContaining({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" }));
    expect(() => bindAcpxCandidateAdmission({ ...candidate(), expiresAt: Date.now() + 60_000 }, { runId: "actual-run", normalizedSessionId: "actual-session" }))
      .toThrow(expect.objectContaining({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" }));
    const staleStartup = { ...candidate(), expiresAt: Date.now() + 60_000, runId: "actual-run", normalizedSessionId: "actual-session" };
    expect(() => parseAcpxCandidateStartupAdmission(staleStartup, { ...expected, runId: "actual-run", normalizedSessionId: "actual-session" }))
      .toThrow(expect.objectContaining({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" }));
    expect(() => assertAcpxExecutionAdmission(profile, staleStartup))
      .toThrow(expect.objectContaining({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" }));
    for (const agent of ["codex", "claude", "grok", "cursor", "pi", "copilot", "kimi", "antigravity"] as const) {
      expect(() => assertAcpxExecutionAdmission(resolveQualifiedAcpxProfile(agent, "caller-selected-model"))).not.toThrow();
    }
  });

  it("declares verified native targets for macOS and Linux and rejects win32", () => {
    expect(Object.keys(ANTIGRAVITY_DISTRIBUTION_PINS).sort()).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
    for (const target of Object.keys(ANTIGRAVITY_DISTRIBUTION_PINS)) {
      const [platform, architecture] = target.split("-");
      expect(isAntigravityNativeTarget(platform, architecture)).toBe(true);
    }
    expect(isAntigravityNativeTarget("win32", "x64")).toBe(false);
  });

  it.each([
    { companyId: "another-company" }, { agent: "codex" }, { model: "gemini-3.8-flash-high" },
    { profileDigest: `sha256:${"a".repeat(64)}` }, { nativeClosureDigest: `sha256:${"b".repeat(64)}` },
    { platform: "linux" }, { architecture: "x64" }, { expiresAt: now }, { expiresAt: now + 86_400_001 },
    { expiresAt: "1800000060000" }, { unknown: true }, { runId: "injected-run" }, { model: "auto" },
  ])("rejects candidate authority %j", change => {
    expect(() => parseAcpxCandidateAdmission({ ...candidate(), ...change }, expected, now)).toThrow(expect.objectContaining({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" }));
  });
});

describe("released Antigravity installation remains cryptographically verified", () => {
  const profile = resolveQualifiedAcpxProfile("antigravity", "gemini-3.8-flash-low");
  const staleAdmission = () => ({ schema: "paperclip.acpx-candidate-admission.v1" as const, companyId: "company-candidate", agent: "antigravity" as const, model: profile.qualificationModel,
    profileDigest: profile.commandDigest, nativeClosureDigest: `sha256:${ANTIGRAVITY_DISTRIBUTION_PINS["darwin-arm64"].closureSha256}`,
    platform: "darwin" as const, architecture: "arm64" as const, expiresAt: Date.now() + 60_000, runId: "run-candidate", normalizedSessionId: "session-candidate" });

  it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("delegates released Antigravity to the exact complete native closure verifier without a candidate grant", async () => {
    const native = { commandDigest: "native-closure-verifier-result" } as integrity.VerifiedAcpxInstallation;
    vi.mocked(integrity.verifyNativeAcpxInstallation).mockResolvedValue(native);
    const result = await verifyAcpxProfileInstallation(profile);
    expect(result.commandDigest).toBe(profile.commandDigest);
    expect(integrity.verifyNativeAcpxInstallation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      expectedClosureSha256: ANTIGRAVITY_DISTRIBUTION_PINS["darwin-arm64"].closureSha256,
      executable: "agy", fixedArguments: ["acp"],
    }));
  });

  it("denies any injected candidate authority before any native files are opened", async () => {
    vi.mocked(integrity.verifyNativeAcpxInstallation).mockClear();
    await expect(verifyAcpxProfileInstallation(profile, staleAdmission())).rejects.toMatchObject({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" });
    await expect(verifyAcpxProfileInstallation(resolveQualifiedAcpxProfile("codex", profile.qualificationModel), staleAdmission())).rejects.toMatchObject({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" });
    expect(integrity.verifyNativeAcpxInstallation).not.toHaveBeenCalled();
  });

  it("rejects any candidate admission at AcpxRuntimeHost.open before installation, credentials, or runtime acquisition", async () => {
    const verifyInstallation = vi.fn(), openRuntime = vi.fn();
    await expect(AcpxRuntimeHost.open({ candidateAdmission: staleAdmission(), runtimeDirectory: "/unused", normalizedSessionId: "session-candidate", workingDirectory: "/unused", agent: "antigravity", model: profile.qualificationModel,
      permissionMode: "deny-all", providerPolicy: { readOnly: true } }, { verifyInstallation, openRuntime, retainAdmissionCleanup: () => {}, reportRetainedCleanupFailure: () => {} })).rejects.toMatchObject({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" });
    expect(verifyInstallation).not.toHaveBeenCalled();
    expect(openRuntime).not.toHaveBeenCalled();
  });
});


describe("trusted Kimi candidate admission", () => {
  const kimiExpected = { companyId: "company-kimi", agent: "kimi", model: "kimi-for-coding" };
  const kimiCandidate = (target: "darwin-arm64" | "linux-x64"): AcpxCandidateAdmission => ({
    schema: "paperclip.acpx-candidate-admission.v1", ...kimiExpected, agent: "kimi",
    profileDigest: resolveQualifiedAcpxProfile("kimi", kimiExpected.model).commandDigest,
    nativeClosureDigest: `sha256:${KIMI_DISTRIBUTION_CLOSURE_SHA256[target]}`,
    platform: target === "darwin-arm64" ? "darwin" : "linux",
    architecture: target === "darwin-arm64" ? "arm64" : "x64", expiresAt: now + 60_000,
  });

  it.each(["darwin-arm64", "linux-x64"] as const)("binds only the current pending Kimi profile and exact %s closure", target => {
    const profile = resolveQualifiedAcpxProfile("kimi", kimiExpected.model);
    if (profile.qualificationStatus === "pending") {
      expect(parseAcpxCandidateAdmission(kimiCandidate(target), kimiExpected, now)).toEqual(kimiCandidate(target));
      expect(() => assertAcpxProfileReleased("kimi")).toThrow("qualification is pending");
      expect(() => assertAcpxExecutionAdmission(profile)).toThrow("qualification is pending");
    } else {
      expect(profile.agentProfileVersion).toBe(17);
      expect(() => assertAcpxProfileReleased("kimi")).not.toThrow();
      expect(() => assertAcpxExecutionAdmission(profile)).not.toThrow();
      expect(() => parseAcpxCandidateAdmission(kimiCandidate(target), kimiExpected, now)).toThrow();
      expect(() => parseAcpxCandidateAdmission({ ...kimiCandidate(target), profileDigest: historicalKimi.commandDigest }, kimiExpected, now)).toThrow();
    }
    const other = target === "darwin-arm64" ? "linux-x64" : "darwin-arm64";
    for (const change of [
      { companyId: "foreign-company" }, { agent: "antigravity" }, { model: "another-model" },
      { model: "auto" }, { model: "default" }, { model: " kimi-for-coding" },
      { profileDigest: `sha256:${"0".repeat(64)}` },
      { nativeClosureDigest: `sha256:${KIMI_DISTRIBUTION_CLOSURE_SHA256[other]}` },
      { platform: "linux", architecture: "arm64" }, { platform: "darwin", architecture: "x64" },
      { expiresAt: now }, { expiresAt: now + 86_400_001 }, { expiresAt: "1800000060000" },
      { unknown: true }, { runId: "injected-run" },
    ]) expect(() => parseAcpxCandidateAdmission({ ...kimiCandidate(target), ...change }, kimiExpected, now)).toThrow(expect.objectContaining({ code: "ACPX_CANDIDATE_ADMISSION_INVALID" }));
  });

  it.each(["darwin-arm64", "linux-x64"] as const)("requires the exact actual host and startup identity for %s", target => {
    const profile = resolveQualifiedAcpxProfile("kimi", kimiExpected.model);
    const source = { ...kimiCandidate(target), expiresAt: Date.now() + 60_000 };
    const identity = { runId: "kimi-run", normalizedSessionId: "kimi-session" };
    const startup = profile.qualificationStatus === "pending" ? bindAcpxCandidateAdmission(source, identity) : { ...source, ...identity };
    if (profile.qualificationStatus !== "pending") expect(() => bindAcpxCandidateAdmission(source, identity)).toThrow();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const architecture = Object.getOwnPropertyDescriptor(process, "arch")!;
    try {
      Object.defineProperty(process, "platform", { ...platform, value: startup.platform });
      Object.defineProperty(process, "arch", { ...architecture, value: startup.architecture });
      if (profile.qualificationStatus === "pending") expect(() => assertAcpxExecutionAdmission(profile, startup)).not.toThrow();
      else {
        expect(() => assertAcpxExecutionAdmission(profile)).not.toThrow();
        expect(() => assertAcpxExecutionAdmission(profile, startup)).toThrow();
      }
      for (const identity of [{ runId: "foreign-run" }, { normalizedSessionId: "foreign-session" }, { model: "foreign-model" }]) {
        expect(() => parseAcpxCandidateStartupAdmission(startup, { ...kimiExpected, runId: "kimi-run", normalizedSessionId: "kimi-session", ...identity })).toThrow();
      }
      expect(() => assertAcpxExecutionAdmission({ ...profile, commandDigest: `sha256:${"f".repeat(64)}` }, startup)).toThrow();
      expect(() => parseAcpxCandidateStartupAdmission(startup, kimiExpected, startup.expiresAt)).toThrow();
      for (const [os, arch] of [["win32", "x64"], ["linux", "arm64"], ["darwin", "x64"],
        target === "darwin-arm64" ? ["linux", "x64"] : ["darwin", "arm64"]]) {
        Object.defineProperty(process, "platform", { ...platform, value: os });
        Object.defineProperty(process, "arch", { ...architecture, value: arch });
        expect(() => assertAcpxExecutionAdmission(profile, startup)).toThrow();
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
      Object.defineProperty(process, "arch", architecture);
    }
  });
});
