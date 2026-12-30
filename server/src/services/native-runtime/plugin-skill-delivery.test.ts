import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { PluginEnvironmentTaskOperation } from "@paperclipai/plugin-sdk";
import {
  NATIVE_RUNTIME_ASSET_SCHEMA,
  canonicalNativeRuntimeContextDigest,
} from "../../vendor/paperclip-runner/index.js";
import type { AuthorizedSkillPackage } from "./remote-skill-delivery.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

const mocks = vi.hoisted(() => ({
  forStaging: vi.fn(),
  readLocalManifest: vi.fn(),
}));

vi.mock("../skill-package-store.js", () => ({
  withSkillPackageReadScope: async (_db: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock("./runtime-context.js", () => ({
  prepareRuntimeContextSource: vi.fn(async () => ({
    described: null,
    forStaging: mocks.forStaging,
  })),
}));

vi.mock("./runtime-skill-preservation.js", () => ({
  readLocalManifest: mocks.readLocalManifest,
}));

import { preparePluginAssets } from "./plugin-skill-delivery.js";

type Prepare = Extract<PluginEnvironmentTaskOperation, { kind: "prepare" }>;

function makeOperation(runId: string, archiveHashSuffix: string): Prepare {
  const digest = archiveHashSuffix.repeat(64).slice(0, 64);
  const base = nativeRuntimeContextFixture();
  const withoutAggregate = {
    prompt: base.prompt,
    instructions: {
      entryPath: "AGENTS.md",
      bundle: {
        schema: NATIVE_RUNTIME_ASSET_SCHEMA,
        rootPath: `/tmp/instructions-${archiveHashSuffix}`,
        digest,
        manifestDigest: digest,
        fileCount: 1,
        totalBytes: 12,
      },
    },
    skills: [
      {
        key: "team-skill",
        runtimeName: "team-skill",
        versionId: "00000000-0000-4000-8000-000000000099",
        bundle: {
          schema: NATIVE_RUNTIME_ASSET_SCHEMA,
          rootPath: `/tmp/skill-${archiveHashSuffix}`,
          digest,
          manifestDigest: digest,
          fileCount: 1,
          totalBytes: 20,
        },
      },
    ],
    mcp: base.mcp,
  };
  const runtimeContext = {
    ...withoutAggregate,
    aggregateDigest: canonicalNativeRuntimeContextDigest(withoutAggregate),
  };
  return {
    kind: "prepare",
    projectIds: ["00000000-0000-4000-8000-000000000001"],
    requirements: {
      schema: "paperclip.runner.launch-requirements.v1",
      identity: {
        runnerInstanceId: "runner-1",
        environmentLeaseId: "lease-1",
        runId,
        normalizedSessionId: "session-1",
        turnId: `turn-${runId}`,
        itemId: `item-${runId}`,
      },
      provider: "codex",
      model: "fixture",
      instructions: "Core policy",
      runtimeContext,
      settings: {},
      approvalPolicy: "never",
      readOnly: false,
      preparedConversation: false,
      includeCollaborationModeInstructions: false,
    },
  } as unknown as Prepare;
}

describe("preparePluginAssets warm file-description caching and access recheck", () => {
  it("reuses cached file descriptions across authorized warm turns but rejects when current-run skill access is revoked", async () => {
    const archiveSha256 = "b".repeat(64);
    const loadSkillFiles = vi.fn(async () => [
      { path: "SKILL.md", sha256: "c".repeat(64), size: 20, mode: 0o644 },
    ]);
    mocks.readLocalManifest.mockResolvedValue({
      expected: "/tmp/instructions-b",
      entries: [{ path: "AGENTS.md", sha256: "d".repeat(64), size: 12, mode: 0o644 }],
    });

    let accessAllowed = true;
    mocks.forStaging.mockImplementation(async (packages?: Map<number, AuthorizedSkillPackage>) => {
      if (!accessAllowed) {
        throw new Error("Pinned skill version is unavailable for recovery");
      }
      const op = makeOperation("run-1", "b");
      packages?.set(0, {
        reference: {
          packageKey: "team-skill",
          versionId: "00000000-0000-4000-8000-000000000099",
          archiveSha256,
          unpackedBytes: 20,
          fileCount: 1,
        },
        files: loadSkillFiles,
        stage: async () => "/tmp/skill.tar",
        recover: async () => undefined,
      } as unknown as AuthorizedSkillPackage);
      return op.requirements.runtimeContext;
    });

    const dispatch = vi.fn(async () => ({
      kind: "prepared",
      taskId: "task-1",
      launch: {
        configurationId: "cfg-1",
        requirementsDigest: `sha256:${"e".repeat(64)}`,
        provider: { kind: "codex" },
      },
    }));

    // Turn 1: populates immutable file-description caches after forStaging authorizes run-1.
    await preparePluginAssets(
      {} as Db,
      { companyId: "comp-1", runId: "run-1", agentId: "agent-1" },
      "task-1",
      makeOperation("run-1", "b"),
      { version: 1, deadline: Date.now() + 10_000 },
      dispatch,
    );
    expect(mocks.forStaging).toHaveBeenCalledTimes(1);
    expect(mocks.readLocalManifest).toHaveBeenCalledTimes(1);
    expect(loadSkillFiles).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Turn 2 (still authorized): re-runs forStaging access check, reuses cached file descriptions without re-reading disk/archive manifests.
    await preparePluginAssets(
      {} as Db,
      { companyId: "comp-1", runId: "run-2", agentId: "agent-1" },
      "task-1",
      makeOperation("run-2", "b"),
      { version: 1, deadline: Date.now() + 10_000 },
      dispatch,
    );
    expect(mocks.forStaging).toHaveBeenCalledTimes(2);
    expect(mocks.readLocalManifest).toHaveBeenCalledTimes(1);
    expect(loadSkillFiles).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(2);

    // Turn 3 (skill team access revoked between warm turns): forStaging runs BEFORE using cached descriptions and denies preparation!
    accessAllowed = false;
    await expect(
      preparePluginAssets(
        {} as Db,
        { companyId: "comp-1", runId: "run-3", agentId: "agent-1" },
        "task-1",
        makeOperation("run-3", "b"),
        { version: 1, deadline: Date.now() + 10_000 },
        dispatch,
      ),
    ).rejects.toThrow("Pinned skill version is unavailable for recovery");
    expect(mocks.forStaging).toHaveBeenCalledTimes(3);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});
