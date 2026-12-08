import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { QUALIFIED_ACPX_PROFILES, resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import {
  ACPX_IDENTITY_RECORD_SCHEMA,
  acpxRuntimeSessionDirectoryName,
  acpxProviderSessionIdentity,
  createAcpxIdentityRecord,
  createAcpxRecoveryBinding,
  verifyExpectedAcpxIdentity,
} from "./recovery-identity.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("ACPX recovery identity", () => {
  // The last source-bound identities, the current versions with a changed
  // upstream release digest, and retained Cursor declarations.
  const changedDigest = `sha256:${"1".repeat(64)}`;
  it.each([
    ["copilot", { agentProfileVersion: 91, commandDigest: "sha256:e4383c48ad21898dfe38609fdc8c0fa9a76dfcb8582a64b5415f107846904aa9" }],
    ["grok", { agentProfileVersion: 19, commandDigest: "sha256:5205c2197b94cfbd3e62fbeea027f2e80d092f736ca52656dda2f7044ba9a5ca" }],
    ["pi", { agentProfileVersion: 36, commandDigest: "sha256:faafb66c09c1efc7eb4eda6baaa5813c975e8a992f9cd333687695aa5522d7dc" }],
    ["copilot", { agentProfileVersion: QUALIFIED_ACPX_PROFILES.copilot.agentProfileVersion, commandDigest: changedDigest }],
    ["grok", { agentProfileVersion: QUALIFIED_ACPX_PROFILES.grok.agentProfileVersion, commandDigest: changedDigest }],
    ["pi", { agentProfileVersion: QUALIFIED_ACPX_PROFILES.pi.agentProfileVersion, commandDigest: changedDigest }],
    ["cursor", "../../../test/fixtures/cursor-acp/profile-v10-identity.json"],
    ["cursor", "../../../test/fixtures/cursor-acp/profile-v7-identity.json"],
    ["cursor", "../../../test/fixtures/cursor-acp/profile-v8-identity.json"],
    ["cursor", "../../../test/fixtures/cursor-acp/profile-v9-identity.json"],
  ] as const)("rejects retained %s sessions after the execution identity changes", async (agent, source) => {
    const fixture = await recoveryFixture();
    const historical = typeof source === "string"
      ? (({ declaration, commandDigest }) => ({ agentProfileVersion: declaration.agentProfileVersion, commandDigest }))(JSON.parse(await readFile(new URL(source, import.meta.url), "utf8")))
      : source;
    const current = resolveQualifiedAcpxProfile(agent, agent === "pi" ? "openrouter/deepseek/deepseek-v4-flash-0731" : fixture.input.requestedModel);
    const input = { ...fixture.input, requestedModel: current.qualificationModel, profile: current, ...(agent === "pi" ? { piThinkingLevel: "low" as const } : {}), ...(agent === "cursor" ? { mode: "agent" } : {}) };
    const next = await createAcpxRecoveryBinding(input);
    const prior = await createAcpxRecoveryBinding({ ...input, profile: { ...current,
      agentProfileVersion: historical.agentProfileVersion, commandDigest: historical.commandDigest } });
    const priorExpected = { ...fixture.expected, profileDigest: prior.commandDigest,
      requestedModel: prior.requestedModel, effectiveModel: prior.effectiveModel,
      ...(agent === "cursor" ? { mode: "agent" as const } : {}), ...(agent === "pi" ? { piThinkingLevel: "low" as const } : {}) };
    const record = createAcpxIdentityRecord(priorExpected, prior);
    expect(next.profileDigest).not.toBe(prior.profileDigest);
    expect(next.profileSessionKey).not.toBe(prior.profileSessionKey);
    expect(() => verifyExpectedAcpxIdentity({ ...priorExpected, profileDigest: next.commandDigest }, next, record)).toThrow(/persisted runtime record/);
  });

  it("keeps a session saved under ACPX 0.13.1 after the ACPX upgrade", async () => {
    const fixture = await recoveryFixture();
    const current = await createAcpxRecoveryBinding(fixture.input);
    const previous = await createAcpxRecoveryBinding({ ...fixture.input,
      profile: { ...fixture.input.profile, acpxVersion: "0.13.1" as never } });
    // The same session key finds the saved ACPX record, and its persisted
    // identity record still verifies.
    expect(current.profileSessionKey).toBe(previous.profileSessionKey);
    expect(current.profileDigest).toBe(previous.profileDigest);
    const expected = { ...fixture.expected, profileDigest: previous.commandDigest };
    const record = createAcpxIdentityRecord(expected, previous);
    expect(acpxProviderSessionIdentity(record, current).acpxRecordId).toBe(record.acpxRecordId);
  });

  it("binds Cursor mode on recovery and rejects missing or changed persisted mode", async () => {
    const fixture = await recoveryFixture();
    const input = { ...fixture.input, profile: resolveQualifiedAcpxProfile("cursor", fixture.input.requestedModel), mode: "agent" };
    const agent = await createAcpxRecoveryBinding(input);
    const plan = await createAcpxRecoveryBinding({ ...input, mode: "plan" });
    expect(agent.mode).toBe("agent");
    expect(plan.profileSessionKey).not.toBe(agent.profileSessionKey);
    const expected = { ...fixture.expected, profileDigest: plan.commandDigest, mode: "plan" as const };
    const record = createAcpxIdentityRecord(expected, plan);
    expect(acpxProviderSessionIdentity(record, plan).mode).toBe("plan");
    expect(() => verifyExpectedAcpxIdentity({ ...expected, mode: undefined }, plan, record)).toThrow(/immutable session/);
    expect(() => verifyExpectedAcpxIdentity(expected, agent, record)).toThrow(/immutable session/);
    expect(() => verifyExpectedAcpxIdentity(expected, plan, { ...record, mode: undefined })).toThrow(/persisted runtime record/);
    const customMode = await createAcpxRecoveryBinding({ ...fixture.input, mode: "provider-custom-mode" });
    expect(customMode.mode).toBe("provider-custom-mode");
  });

  it("binds Claude effort to recovery and rejects changed or omitted effort", async () => {
    const fixture = await recoveryFixture();
    const profile = resolveQualifiedAcpxProfile("claude", "claude-opus-5-5");
    const input = { ...fixture.input, profile, requestedModel: profile.qualificationModel, claudeEffort: "high" as const };
    const high = await createAcpxRecoveryBinding(input);
    const low = await createAcpxRecoveryBinding({ ...input, claudeEffort: "low" });
    expect(low.profileSessionKey).not.toBe(high.profileSessionKey);
    const expected = { ...fixture.expected, profileDigest: high.commandDigest, requestedModel: high.requestedModel, effectiveModel: high.effectiveModel, claudeEffort: "high" as const };
    const saved = createAcpxIdentityRecord(expected, high);
    expect(acpxProviderSessionIdentity(saved, high).claudeEffort).toBe("high");
    expect(() => verifyExpectedAcpxIdentity({ ...expected, claudeEffort: undefined }, high, saved)).toThrow("immutable");
    expect(() => verifyExpectedAcpxIdentity(expected, high, { ...saved, claudeEffort: undefined })).toThrow("persisted");
    expect(() => verifyExpectedAcpxIdentity(expected, low, saved)).toThrow("immutable");
  });
  it("binds Grok effort to recovery and rejects changed or omitted effort", async () => {
    const fixture = await recoveryFixture();
    const profile = resolveQualifiedAcpxProfile("grok", "grok-4.7");
    const input = { ...fixture.input, profile, requestedModel: profile.qualificationModel, grokEffort: "high" as const };
    const high = await createAcpxRecoveryBinding(input);
    const low = await createAcpxRecoveryBinding({ ...input, grokEffort: "low" });
    expect(low.profileSessionKey).not.toBe(high.profileSessionKey);
    const expected = { ...fixture.expected, profileDigest: high.commandDigest, requestedModel: high.requestedModel, effectiveModel: high.effectiveModel, grokEffort: "high" as const };
    const saved = createAcpxIdentityRecord(expected, high);
    expect(acpxProviderSessionIdentity(saved, high).grokEffort).toBe("high");
    expect(() => verifyExpectedAcpxIdentity({ ...expected, grokEffort: undefined }, high, saved)).toThrow("immutable");
    expect(() => verifyExpectedAcpxIdentity(expected, high, { ...saved, grokEffort: undefined })).toThrow("persisted");
    expect(() => verifyExpectedAcpxIdentity(expected, low, saved)).toThrow("immutable");
  });

  it("fences changed or omitted Grok search policy across recovery", async () => {
    const fixture = await recoveryFixture();
    const profile = resolveQualifiedAcpxProfile("grok", "grok-4.7");
    const input = { ...fixture.input, profile, requestedModel: "grok-4.7", grokDisableWebSearch: true };
    const disabled = await createAcpxRecoveryBinding(input);
    const enabled = await createAcpxRecoveryBinding({ ...input, grokDisableWebSearch: false });
    expect(enabled.profileSessionKey).not.toBe(disabled.profileSessionKey);
    const expected = { ...fixture.expected, profileDigest: disabled.commandDigest, requestedModel: "grok-4.7", effectiveModel: "grok-4.7", grokDisableWebSearch: true };
    const saved = createAcpxIdentityRecord(expected, disabled);
    expect(() => verifyExpectedAcpxIdentity(expected, disabled, { ...saved, grokDisableWebSearch: undefined })).toThrow("persisted");
    expect(() => verifyExpectedAcpxIdentity(expected, enabled, saved)).toThrow("immutable");
  });

  it("binds Pi thinking mode and rejects old or mismatched warm identities", async () => {
    const fixture = await recoveryFixture();
    const profile = resolveQualifiedAcpxProfile("pi", "openrouter/deepseek/deepseek-v4-flash-0731");
    const input = { ...fixture.input, profile, requestedModel: profile.qualificationModel, piThinkingLevel: "low" as const };
    const low = await createAcpxRecoveryBinding(input);
    const high = await createAcpxRecoveryBinding({ ...input, piThinkingLevel: "high" });
    expect(low.profileSessionKey).not.toBe(high.profileSessionKey);
    const expected = { ...fixture.expected, profileDigest: low.commandDigest, requestedModel: low.requestedModel, effectiveModel: low.effectiveModel, piThinkingLevel: "low" as const };
    const persisted = createAcpxIdentityRecord(expected, low);
    expect(acpxProviderSessionIdentity(persisted, low).piThinkingLevel).toBe("low");
    expect(() => verifyExpectedAcpxIdentity({ ...expected, piThinkingLevel: undefined }, low, persisted)).toThrow(/immutable/);
    expect(() => verifyExpectedAcpxIdentity(expected, low, { ...persisted, piThinkingLevel: undefined })).toThrow(/persisted/);
    expect(() => verifyExpectedAcpxIdentity(expected, high, persisted)).toThrow(/immutable/);
    await expect(createAcpxRecoveryBinding({ ...input, piThinkingLevel: undefined })).rejects.toThrow(/explicit/);
  });

  it("fences changes to home mode or provider home without binding ownership to that home", async () => {
    const fixture = await recoveryFixture();
    const common = { runtimeDirectory: join(temporaryDirectories.at(-1)!, "runtime"), normalizedSessionId: "session-1",
      workingDirectory: fixture.workspace, profile: resolveQualifiedAcpxProfile("codex", "gpt-5.6-sol"),
      requestedModel: "gpt-5.6-sol", permissionMode: "approve-reads" as const };
    const isolated = await createAcpxRecoveryBinding(common);
    const first = await createAcpxRecoveryBinding({ ...common, homeBinding: { HOME: "/users/one" } });
    const same = await createAcpxRecoveryBinding({ ...common, homeBinding: { HOME: "/users/one" } });
    const other = await createAcpxRecoveryBinding({ ...common, homeBinding: { HOME: "/users/two" } });
    expect(first.profileSessionKey).toBe(same.profileSessionKey);
    expect(first.profileSessionKey).not.toBe(isolated.profileSessionKey);
    expect(first.profileSessionKey).not.toBe(other.profileSessionKey);
    expect(first.runtimeRoot).toBe(isolated.runtimeRoot);
  });

  it("recovers every historical combination of default XDG directories and fences other homes", async () => {
    const { input, binding } = await recoveryFixture();
    // Freeze the old release and its profile digest as written by the pre-normalization runner.
    const profile = { ...input.profile, agentProfileVersion: 1,
      agentServerVersion: "0.73.0", agentRuntimeVersion: "0.3.328",
      commandDigest: "sha256:9d73d1f0f121fb96cc8badb28c22d5bff02d8582eb2e40360a81c189e1b9422a" };
    const home = { HOME: "/home/worker", CLAUDE_CONFIG_DIR: "/task/home/.claude" };
    const defaults = { XDG_CONFIG_HOME: "/home/worker/.config", XDG_DATA_HOME: "/home/worker/.local/share",
      XDG_CACHE_HOME: "/home/worker/.cache" };
    // Captured from the old runner, in config/data/cache bit order.
    const historicalDigests = [
      "6443287fcc4cdfb97e9dc47d51c781dc8c5881daf2c7622a375fc20af36ebeeb",
      "8307aac8b23a64393029a3614526c17e7029eeae9fedac453aacf7af2697c869",
      "23c10e05a56ad63be104c21e0a9632ba70f2282c298e0f9e6e401787d5188d00",
      "ed6f68f51317f5c84582ff65405899af1db60c719aefd2a3a4d4895314d4502e",
      "7497054b56a2296d343c868fac8cdfef30c5a05e85180d21fea19884ae88a238",
      "d853222abb7dd8955142946c8b59557f0011d4497233b2a80c8200246fba9095",
      "fd0f73f383bf26b4ac501023d53f853cd23e75678094c5ebd758f231092d5aaf",
      "fc33852d79547658b834aa5c0728559699396c0c4fb75888afd6bd3a2bfabf2f",
    ];
    const bind = (homeBinding: Record<string, string>, expectedRecordId?: string) =>
      createAcpxRecoveryBinding({ ...input, profile, homeBinding, expectedRecordId });
    const canonical = await bind(home);
    expect(canonical.profileDigest).toBe(`sha256:${historicalDigests[0]}`);
    for (const [mask, hash] of historicalDigests.entries()) {
      const configured = Object.entries(defaults).filter((_, index) => (mask & (1 << index)) !== 0);
      expect(await bind({ ...home, ...Object.fromEntries(configured) })).toEqual(canonical);
      const profileDigest = `sha256:${hash}`;
      const profileSessionKey = digest(JSON.stringify({
        normalizedSessionId: input.normalizedSessionId, permissionMode: input.permissionMode, profileDigest,
        requestedModel: input.requestedModel, workspaceDigest: binding.workspaceDigest, workspacePath: binding.workspacePath,
      })).replace("sha256:", "paperclip-");
      for (const environment of [home, { ...home, ...defaults }]) {
        expect(await bind(environment, profileSessionKey)).toMatchObject({ profileDigest, profileSessionKey });
      }
      for (const key of [...Object.keys(defaults), "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
        const different = await bind({ ...home, [key]: "/other/path" }, profileSessionKey);
        expect(different.profileSessionKey).not.toBe(profileSessionKey);
      }
    }
  });

  it("derives one stable, filesystem-safe runtime directory name", () => {
    expect(acpxRuntimeSessionDirectoryName("session/1")).toMatch(
      /^session_1-[0-9a-f]{16}$/,
    );
    expect(acpxRuntimeSessionDirectoryName("...")).toMatch(
      /^session-[0-9a-f]{16}$/,
    );
    expect(acpxRuntimeSessionDirectoryName("session/1")).toBe(
      acpxRuntimeSessionDirectoryName("session/1"),
    );
    expect(acpxRuntimeSessionDirectoryName("session/1")).not.toBe(
      acpxRuntimeSessionDirectoryName("session_1"),
    );
  });

  it("binds the canonical workspace, profile, model, policy, and session", async () => {
    const fixture = await recoveryFixture();
    expect(fixture.binding.runtimeRoot).toContain("session-1-");
    expect(fixture.binding.workspaceDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fixture.binding.profileSessionKey).toMatch(
      /^paperclip-[0-9a-f]{64}$/,
    );
    expect(fixture.binding.workspacePath).toBe(
      await realpath(fixture.workspace),
    );

    const record = createAcpxIdentityRecord(fixture.expected, fixture.binding);
    expect(record).toMatchObject({
      schema: ACPX_IDENTITY_RECORD_SCHEMA,
      normalizedSessionId: "session-1",
      permissionMode: "approve-reads",
    });
    expect(acpxProviderSessionIdentity(record, fixture.binding)).toEqual({
      kind: "acpx",
      normalizedSessionId: "session-1",
      acpxRecordId: fixture.expected.acpxRecordId,
      backendSessionId: fixture.expected.backendSessionId,
      agentSessionId: fixture.expected.agentSessionId,
      profileDigest: fixture.binding.commandDigest,
      workspaceDigest: fixture.binding.workspaceDigest,
      requestedModel: fixture.binding.requestedModel,
      effectiveModel: fixture.binding.effectiveModel,
      permissionMode: "approve-reads",
      providerLifetimeFenceCandidates: [60_001, 60_002, 60_003],
    });
    expect(() =>
      verifyExpectedAcpxIdentity(fixture.expected, fixture.binding, record),
    ).not.toThrow();
  });

  it("rejects restoration across task execution-policy changes", async () => {
    const fixture = await recoveryFixture();
    const readonly = await createAcpxRecoveryBinding({ ...fixture.input, providerPolicy: { readOnly: true } });
    const writable = await createAcpxRecoveryBinding({ ...fixture.input, providerPolicy: { readOnly: false } });
    const record = createAcpxIdentityRecord(fixture.expected, readonly);
    expect(readonly.profileSessionKey).not.toBe(writable.profileSessionKey);
    expect(readonly.profileDigest).not.toBe(writable.profileDigest);
    expect(() => verifyExpectedAcpxIdentity(fixture.expected, writable, record)).toThrow("persisted runtime record");
    const changedRoots = await createAcpxRecoveryBinding({ ...fixture.input,
      providerPolicy: { readOnly: true, protectedPaths: ["/another-protected-root"] } });
    expect(changedRoots.profileSessionKey).not.toBe(readonly.profileSessionKey);
    await expect(createAcpxRecoveryBinding({ ...fixture.input,
      providerPolicy: { readOnly: "yes" as never } })).rejects.toThrow("valid task execution policy");
  });

  it("uses collision-resistant roots and policy-bound provider keys", async () => {
    const fixture = await recoveryFixture();
    const otherSession = await createAcpxRecoveryBinding({
      ...fixture.input,
      normalizedSessionId: "session/1",
    });
    const otherPolicy = await createAcpxRecoveryBinding({
      ...fixture.input,
      permissionMode: "deny-all",
    });
    const otherRuntimePackage = await createAcpxRecoveryBinding({
      ...fixture.input,
      profile: {
        ...fixture.input.profile,
        agentRuntimePackage: "@paperclip/test-runtime",
      },
    });
    const otherRuntimeVersion = await createAcpxRecoveryBinding({
      ...fixture.input,
      profile: {
        ...fixture.input.profile,
        agentRuntimeVersion: "99.0.0",
      },
    });

    expect(otherSession.runtimeRoot).not.toBe(fixture.binding.runtimeRoot);
    expect(otherPolicy.profileSessionKey).not.toBe(
      fixture.binding.profileSessionKey,
    );
    expect(otherRuntimePackage.profileDigest).not.toBe(
      fixture.binding.profileDigest,
    );
    expect(otherRuntimePackage.profileSessionKey).not.toBe(
      fixture.binding.profileSessionKey,
    );
    expect(otherRuntimeVersion.profileDigest).not.toBe(
      fixture.binding.profileDigest,
    );
    expect(otherRuntimeVersion.profileSessionKey).not.toBe(
      fixture.binding.profileSessionKey,
    );
  });

  it("rejects immutable workspace, profile, model, and policy drift", async () => {
    const fixture = await recoveryFixture();
    for (const changed of [
      { ...fixture.expected, workspaceDigest: digest("different") },
      { ...fixture.expected, profileDigest: digest("different") },
      { ...fixture.expected, requestedModel: "other" },
      { ...fixture.expected, permissionMode: "deny-all" as const },
      { ...fixture.expected, permissionMode: undefined },
    ]) {
      expect(() =>
        verifyExpectedAcpxIdentity(changed, fixture.binding, null),
      ).toThrow(expect.objectContaining({ code: "ACPX_PERSISTED_SESSION_IDENTITY_MISMATCH" }));
    }
  });

  it("rejects schema-less records that cannot prove session provenance", async () => {
    const fixture = await recoveryFixture();
    const legacy = {
      acpxRecordId: fixture.expected.acpxRecordId,
      backendSessionId: fixture.expected.backendSessionId,
      agentSessionId: fixture.expected.agentSessionId,
      requestedModel: fixture.expected.requestedModel,
      effectiveModel: fixture.expected.effectiveModel,
      profileDigest: fixture.input.profile.commandDigest,
    };
    expect(() =>
      verifyExpectedAcpxIdentity(fixture.expected, fixture.binding, legacy),
    ).toThrow(/Unsupported ACPX identity record schema/);

    const otherBinding = await createAcpxRecoveryBinding({
      ...fixture.input,
      normalizedSessionId: "other-session",
    });
    expect(() =>
      verifyExpectedAcpxIdentity(
        {
          ...fixture.expected,
          normalizedSessionId: otherBinding.normalizedSessionId,
          profileDigest: otherBinding.commandDigest,
          workspaceDigest: otherBinding.workspaceDigest,
        },
        otherBinding,
        legacy,
      ),
    ).toThrow(/Unsupported ACPX identity record schema/);

    const otherWorkspace = join(fixture.root, "other-workspace");
    await mkdir(otherWorkspace);
    const otherWorkspaceBinding = await createAcpxRecoveryBinding({
      ...fixture.input,
      workingDirectory: otherWorkspace,
    });
    expect(() =>
      verifyExpectedAcpxIdentity(
        {
          ...fixture.expected,
          workspaceDigest: otherWorkspaceBinding.workspaceDigest,
        },
        otherWorkspaceBinding,
        legacy,
      ),
    ).toThrow(/Unsupported ACPX identity record schema/);
  });

  it("rejects early v1 command digests across qualified-profile drift", async () => {
    const fixture = await recoveryFixture();
    const earlyV1 = {
      ...createAcpxIdentityRecord(fixture.expected, fixture.binding),
      profileDigest: fixture.input.profile.commandDigest,
    };

    expect(() =>
      verifyExpectedAcpxIdentity(fixture.expected, fixture.binding, earlyV1),
    ).toThrow(/persisted runtime record/);
    const changedBinding = await createAcpxRecoveryBinding({
      ...fixture.input,
      profile: {
        ...fixture.input.profile,
        agentRuntimeVersion: "99.0.0",
      },
    });
    expect(changedBinding.profileDigest).not.toBe(
      fixture.binding.profileDigest,
    );
    expect(changedBinding.commandDigest).toBe(fixture.binding.commandDigest);
    expect(() =>
      verifyExpectedAcpxIdentity(
        {
          ...fixture.expected,
          profileDigest: changedBinding.commandDigest,
        },
        changedBinding,
        earlyV1,
      ),
    ).toThrow(/persisted runtime record/);
  });

  it("rejects malformed records and unsafe workspace roots", async () => {
    const fixture = await recoveryFixture();
    expect(() =>
      verifyExpectedAcpxIdentity(fixture.expected, fixture.binding, {
        ...createAcpxIdentityRecord(fixture.expected, fixture.binding),
        unexpected: true,
      }),
    ).toThrow(/unknown field/);
    expect(() =>
      verifyExpectedAcpxIdentity(fixture.expected, fixture.binding, {
        ...createAcpxIdentityRecord(fixture.expected, fixture.binding),
        schema: "paperclip.runner.acpx-identity.v1",
      }),
    ).toThrow(/Unsupported ACPX identity record schema/);
    const missingPermissionMode = createAcpxIdentityRecord(
      fixture.expected,
      fixture.binding,
    ) as Partial<ReturnType<typeof createAcpxIdentityRecord>>;
    delete missingPermissionMode.permissionMode;
    expect(() =>
      verifyExpectedAcpxIdentity(
        fixture.expected,
        fixture.binding,
        missingPermissionMode,
      ),
    ).toThrow(/permission mode is invalid/);
    const missingFenceCandidates = createAcpxIdentityRecord(
      fixture.expected,
      fixture.binding,
    ) as Partial<ReturnType<typeof createAcpxIdentityRecord>>;
    delete missingFenceCandidates.providerLifetimeFenceCandidates;
    expect(() =>
      verifyExpectedAcpxIdentity(
        fixture.expected,
        fixture.binding,
        missingFenceCandidates,
      ),
    ).toThrow(/lifetime fence candidates are invalid/);
    expect(() =>
      verifyExpectedAcpxIdentity(fixture.expected, fixture.binding, {
        ...createAcpxIdentityRecord(fixture.expected, fixture.binding),
        providerLifetimeFenceCandidates: [60_001, 60_002, 60_004],
      }),
    ).toThrow(/does not match the persisted runtime record/);

    await expect(
      createAcpxRecoveryBinding({
        ...fixture.input,
        workingDirectory: parse(fixture.workspace).root,
      }),
    ).rejects.toThrow(/non-root directory/);
    const file = join(fixture.root, "file");
    await writeFile(file, "not a directory");
    await expect(
      createAcpxRecoveryBinding({
        ...fixture.input,
        workingDirectory: file,
      }),
    ).rejects.toThrow(/non-root directory/);
  });
});

async function recoveryFixture() {
  const root = await mkdtemp(join(tmpdir(), "paperclip-acpx-recovery-"));
  temporaryDirectories.push(root);
  const workspace = join(root, "workspace");
  const runtimeDirectory = join(root, "runtime");
  await Promise.all([mkdir(workspace), mkdir(runtimeDirectory)]);
  const profile = resolveQualifiedAcpxProfile("claude", "claude-sonnet-5");
  const input = {
    runtimeDirectory,
    normalizedSessionId: "session-1",
    workingDirectory: workspace,
    profile,
    requestedModel: "claude-sonnet-5",
    permissionMode: "approve-reads" as const,
  };
  const binding = await createAcpxRecoveryBinding(input);
  const expected = {
    kind: "acpx" as const,
    normalizedSessionId: input.normalizedSessionId,
    acpxRecordId: "record-1",
    backendSessionId: "backend-1",
    agentSessionId: "agent-1",
    profileDigest: binding.commandDigest,
    workspaceDigest: binding.workspaceDigest,
    requestedModel: binding.requestedModel,
    effectiveModel: binding.effectiveModel,
    permissionMode: binding.permissionMode,
    providerLifetimeFenceCandidates: [60_001, 60_002, 60_003] as const,
  };
  return { root, workspace, input, binding, expected };
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}
