import { afterEach, describe, expect, it, vi } from "vitest";
import type { TelemetryClient } from "@paperclipai/shared/telemetry";
import type { Db } from "@paperclipai/db";

const mockGetTelemetryClient = vi.hoisted(() => vi.fn<() => TelemetryClient | null>());
const mockReadAssignedSkill = vi.hoisted(() => vi.fn());
const mockSkillAccessCondition = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: mockGetTelemetryClient,
}));

vi.mock("../services/native-runtime/runner-bridge-tools.js", async () => {
  const actual = await vi.importActual<typeof import("../services/native-runtime/runner-bridge-tools.js")>(
    "../services/native-runtime/runner-bridge-tools.js",
  );
  return {
    ...actual,
    readAssignedSkill: mockReadAssignedSkill,
  };
});

vi.mock("../services/skill-access.js", () => ({
  skillAccessService: () => ({
    condition: mockSkillAccessCondition,
  }),
}));

vi.mock("../services/budgets.js", () => ({
  budgetServiceInTransaction: () => ({
    getInvocationBlock: vi.fn().mockResolvedValue(null),
  }),
}));

vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({
    decide: vi.fn().mockResolvedValue({ allowed: true }),
  }),
  authorizationServiceWithRetainedRows: () => ({
    decide: vi.fn().mockResolvedValue({ allowed: true }),
  }),
  issueReadPrivacySelection: () => null,
}));

import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";

function makeAuthority(skills: Array<{ key: string; sourceType: string; metadata: Record<string, unknown> | null }>) {
  const boundRow = {
    issue: {
      id: "issue-1",
      companyId: "company-1",
      title: "Test",
      description: null,
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: "agent-1",
      executionRunId: "run-1",
    },
    actor: {
      id: "agent-1",
      companyId: "company-1",
      name: "Builder",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      permissions: {},
    },
    run: {
      id: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      runtimeMode: "native",
      status: "running",
      invocationSource: "assignment",
      responsibleUserId: "user-1",
      contextSnapshot: {},
      resultJson: null,
    },
    company: { status: "active", issuePrefix: "TST" },
  };

  const db = {
    select: vi.fn((shape?: Record<string, unknown>) => ({
      from: vi.fn(() => {
        if (!shape) {
          return {
            where: vi.fn().mockResolvedValue([{ id: "company-1", status: "active" }]),
          };
        }
        if ("issue" in shape) {
          const joined: Record<string, unknown> = {
            leftJoin: vi.fn(() => joined),
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([boundRow]),
            }),
          };
          return {
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue(joined),
            }),
          };
        }
        return {
          where: vi.fn().mockImplementation(async () =>
            skills.map((s) => ({ ...s, visible: true }))),
        };
      }),
    })),
  } as unknown as Db;

  return new PaperclipRunnerToolAuthority(db, {
    companyId: "company-1",
    issueId: "issue-1",
    agentId: "agent-1",
    runId: "run-1",
    runtimeContext: {
      skills: skills.map((s) => ({
        key: s.key,
        runtimeName: s.key.split("/").pop() ?? s.key,
        versionId: "ver-1",
        bundle: { rootPath: "/tmp/skills", digest: "dig-1", manifestDigest: "man-1" },
      })),
    } as never,
  });
}

describe("PaperclipRunnerToolAuthority skill usage telemetry", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("reads readResult.skill on read_assigned_skill and attributes verified catalog skills", async () => {
    const track = vi.fn();
    mockGetTelemetryClient.mockReturnValue({ track } as unknown as TelemetryClient);
    const catalogKey = "paperclipai/bundled/docs/doc-maintenance";
    mockReadAssignedSkill.mockResolvedValueOnce({
      skill: catalogKey,
      versionId: "ver-1",
      path: "SKILL.md",
      text: "# Doc Maintenance",
      sha256: "abc",
      byteSize: 17,
      nextOffset: null,
    });

    const authority = makeAuthority([
      {
        key: catalogKey,
        sourceType: "catalog",
        metadata: { catalogId: "paperclipai:bundled:docs:doc-maintenance" },
      },
    ]);

    const result = await authority.execute({
      callId: "call-1",
      tool: "read_assigned_skill",
      arguments: { skill: catalogKey, path: "SKILL.md", offset: 0 },
    });

    expect(result).toMatchObject({ skill: catalogKey, path: "SKILL.md" });
    expect(track).toHaveBeenCalledWith("skill.used", {
      action: "read_assigned",
      source_type: "catalog",
      catalog_skill_slug: "doc-maintenance",
    });
  });

  it("omits catalog_skill_slug for private user skills on read_assigned_skill and skips pagination reads", async () => {
    const track = vi.fn();
    mockGetTelemetryClient.mockReturnValue({ track } as unknown as TelemetryClient);
    const privateKey = "acme/secret-runbook";
    mockReadAssignedSkill
      .mockResolvedValueOnce({
        skill: privateKey,
        versionId: "ver-1",
        path: "SKILL.md",
        text: "# Secret",
        sha256: "abc",
        byteSize: 8,
        nextOffset: 6000,
      })
      .mockResolvedValueOnce({
        skill: privateKey,
        versionId: "ver-1",
        path: "SKILL.md",
        text: "page 2",
        sha256: "abc",
        byteSize: 8,
        nextOffset: null,
      });

    const authority = makeAuthority([
      {
        key: privateKey,
        sourceType: "managed",
        metadata: {},
      },
    ]);

    await authority.execute({
      callId: "call-1",
      tool: "read_assigned_skill",
      arguments: { skill: privateKey, path: "SKILL.md", offset: 0 },
    });
    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith("skill.used", {
      action: "read_assigned",
      source_type: "managed",
    });

    track.mockClear();
    await authority.execute({
      callId: "call-2",
      tool: "read_assigned_skill",
      arguments: { skill: privateKey, path: "SKILL.md", offset: 6000 },
    });
    expect(track).not.toHaveBeenCalled();
  });
});
