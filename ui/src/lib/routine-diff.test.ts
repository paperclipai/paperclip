import { describe, expect, it } from "vitest";
import type { RoutineRevision } from "@paperclipai/shared";
import { buildLineDiff } from "./line-diff";
import {
  collectRoutineRestoreWarnings,
  computeRoutineFieldChanges,
  computeRoutineHistoryFieldChanges,
  formatCronCadence,
  summarizeRoutineCadence,
  toUnifiedDiffLines,
} from "./routine-diff";

function makeRevision(
  revisionNumber: number,
  overrides: Partial<RoutineRevision["snapshot"]["routine"]> = {},
  triggers: RoutineRevision["snapshot"]["triggers"] = [],
): RoutineRevision {
  return {
    id: `rev-${revisionNumber}`,
    companyId: "company-1",
    routineId: "routine-1",
    revisionNumber,
    title: overrides.title ?? "Hourly pull request follow-up",
    description: overrides.description ?? "Default instructions",
    changeSummary: null,
    restoredFromRevisionId: null,
    createdByAgentId: "agent-1",
    createdByUserId: null,
    createdByRunId: "run-1",
    createdAt: new Date("2026-12-22T12:00:00Z"),
    snapshot: {
      version: 1,
      routine: {
        id: "routine-1",
        companyId: "company-1",
        projectId: "proj-1",
        goalId: null,
        parentIssueId: null,
        title: "Hourly pull request follow-up",
        description: "Default instructions",
        assigneeAgentId: "agent-1",
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        activityGatePolicy: "always",
        activityGateScope: "company",
        variables: [],
        env: null,
        responsibleUserId: null,
        ...overrides,
      },
      triggers,
    },
  };
}

describe("routine-diff", () => {
  it("formats common cron expressions into plain-English cadence labels", () => {
    expect(formatCronCadence("0 * * * *")).toBe("Every hour");
    expect(formatCronCadence("*/15 * * * *")).toBe("Every 15 minutes");
    expect(formatCronCadence("0 9 * * 1-5", "America/Los_Angeles")).toBe("Weekdays at 9:00 AM Los Angeles");
    expect(formatCronCadence("30 14 * * *", "UTC")).toBe("Daily at 2:30 PM UTC");
  });

  it("computes structured field changes including schedule, assignee, status, and secret bindings without leaking values", () => {
    const rev1 = makeRevision(
      1,
      {
        status: "paused",
        assigneeAgentId: "agent-1",
        env: {
          PLAIN_KEY: "old-plain-value",
          GH_TOKEN: { type: "secret_ref", secretId: "sec-1", version: 1 },
        },
      },
      [
        {
          id: "trig-1",
          kind: "schedule",
          label: "Hourly",
          enabled: true,
          cronExpression: "0 * * * *",
          timezone: "UTC",
          publicId: null,
          signingMode: null,
          replayWindowSec: null,
        },
      ],
    );
    const rev2 = makeRevision(
      2,
      {
        status: "active",
        assigneeAgentId: "agent-2",
        env: {
          PLAIN_KEY: "new-plain-value",
          GH_TOKEN: { type: "secret_ref", secretId: "sec-1", version: "latest" },
          NEW_SECRET: { type: "secret_ref", secretId: "sec-2", version: "latest" },
        },
      },
      [
        {
          id: "trig-1",
          kind: "schedule",
          label: "Weekdays",
          enabled: true,
          cronExpression: "0 9 * * 1-5",
          timezone: "UTC",
          publicId: null,
          signingMode: null,
          replayWindowSec: null,
        },
      ],
    );

    const lookups = {
      agents: { "agent-1": "Maya", "agent-2": "Codie" },
      secrets: { "sec-1": "GITHUB_TOKEN", "sec-2": "OPENAI_API_KEY" },
    };

    const changes = computeRoutineFieldChanges(rev1, rev2, lookups);
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "status", before: "Paused", after: "Active" }),
        expect.objectContaining({ key: "assigneeAgentId", before: "Maya", after: "Codie" }),
        expect.objectContaining({
          key: "env:GH_TOKEN",
          before: "secret_ref → GITHUB_TOKEN v1",
          after: "secret_ref → GITHUB_TOKEN latest",
        }),
        expect.objectContaining({
          key: "env:PLAIN_KEY",
          before: "plain (set)",
          after: "plain (changed)",
        }),
        expect.objectContaining({
          key: "trigger:trig-1",
          kind: "schedule",
          before: "Every hour",
          after: "Weekdays at 9:00 AM UTC",
          detail: "0 9 * * 1-5",
        }),
      ]),
    );
    expect(JSON.stringify(changes)).not.toContain("old-plain-value");
    expect(JSON.stringify(changes)).not.toContain("new-plain-value");

    const gateRev1 = makeRevision(1, {
      activityGatePolicy: "always",
      activityGateScope: "company",
      goalId: null,
      parentIssueId: null,
    });
    const gateRev2 = makeRevision(2, {
      activityGatePolicy: "require_external_activity",
      activityGateScope: "project",
      goalId: "goal-1",
      parentIssueId: "issue-1",
    });
    const gateChanges = computeRoutineFieldChanges(gateRev1, gateRev2);
    expect(gateChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "activityGatePolicy", before: "always", after: "require external activity" }),
        expect.objectContaining({ key: "activityGateScope", before: "company", after: "project" }),
        expect.objectContaining({ key: "goalId", before: "None", after: "goal-1" }),
        expect.objectContaining({ key: "parentIssueId", before: "None", after: "issue-1" }),
      ]),
    );

    // Legacy snapshots missing activityGatePolicy / activityGateScope default to always / company.
    const legacyRev = makeRevision(1, {
      activityGatePolicy: undefined as unknown as "always",
      activityGateScope: undefined as unknown as "company",
    });
    const currentRev = makeRevision(2, {
      activityGatePolicy: "always",
      activityGateScope: "company",
    });
    expect(computeRoutineFieldChanges(legacyRev, currentRev)).toEqual([]);

    const historyChanges = computeRoutineHistoryFieldChanges(rev1, rev2, lookups);
    expect(historyChanges.some((c) => c.field === "Default agent" && c.oldValue === "Maya" && c.newValue === "Codie")).toBe(true);
    expect(summarizeRoutineCadence(rev2.snapshot.triggers)).toBe("Weekdays at 9:00 AM UTC");
  });

  it("collapses unchanged context lines into hunks when requested", () => {
    const before = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join("\n");
    const afterLines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`);
    afterLines[6] = "Line 7 updated";
    const rows = buildLineDiff(before, afterLines.join("\n"));

    const collapsed = toUnifiedDiffLines(rows, { collapseUnchanged: true, contextRadius: 2 });
    expect(collapsed.added).toBe(1);
    expect(collapsed.removed).toBe(1);
    expect(collapsed.hasCollapsedContext).toBe(true);
    expect(collapsed.lines[0]?.kind).toBe("hunk");
    expect(collapsed.lines.length).toBeLessThan(rows.length);

    const full = toUnifiedDiffLines(rows, { collapseUnchanged: false });
    expect(full.hasCollapsedContext).toBe(false);
    expect(full.lines.length).toBe(rows.length);
  });

  it("collects webhook recreation and env revert warnings for restore", () => {
    const target = makeRevision(
      1,
      { env: { GH_TOKEN: { type: "secret_ref", secretId: "sec-1", version: 1 } } },
      [
        {
          id: "wh-1",
          kind: "webhook",
          label: "GitHub PR hook",
          enabled: true,
          cronExpression: null,
          timezone: null,
          publicId: "pub-1",
          signingMode: "hmac_sha256",
          replayWindowSec: 300,
        },
      ],
    );
    const current = makeRevision(2, { env: null }, []);
    const warnings = collectRoutineRestoreWarnings(target, current);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('Webhook trigger "GitHub PR hook"');
    expect(warnings[1]).toContain("1 key added");
  });

  it("diffs model and thinking effort overrides between revisions", () => {
    const before = makeRevision(1, { assigneeAdapterOverrides: null }, []);
    const after = makeRevision(
      2,
      {
        assigneeAdapterOverrides: {
          adapterConfig: {
            model: "gpt-5.4",
            modelReasoningEffort: "high",
          },
        },
      },
      [],
    );
    const changes = computeRoutineHistoryFieldChanges(before, after, {});
    expect(changes).toContainEqual({
      field: "Model & effort",
      oldValue: "Agent default",
      newValue: "gpt-5.4 · effort: high",
    });
    const structured = computeRoutineFieldChanges(before, after, {});
    expect(structured).toContainEqual({
      key: "assigneeAdapterOverrides",
      label: "Model & effort",
      kind: "assignee",
      before: "Agent default",
      after: "gpt-5.4 · effort: high",
    });
  });

  it("reports override diffs when useProjectWorkspace or custom adapterConfig keys change", () => {
    const rev1 = makeRevision(
      1,
      {
        assigneeAdapterOverrides: {
          useProjectWorkspace: true,
          adapterConfig: { model: "gpt-5.4", maxTurns: 10 },
        },
      },
      [],
    );
    const rev2 = makeRevision(
      2,
      {
        assigneeAdapterOverrides: {
          useProjectWorkspace: false,
          adapterConfig: { model: "gpt-5.4", maxTurns: 25 },
        },
      },
      [],
    );
    const historyChanges = computeRoutineHistoryFieldChanges(rev1, rev2, {});
    expect(historyChanges).toContainEqual({
      field: "Model & effort",
      oldValue: "gpt-5.4 · +1 custom setting · project workspace",
      newValue: "gpt-5.4 · +1 custom setting · no project workspace",
    });

    const rev3 = makeRevision(
      3,
      {
        assigneeAdapterOverrides: {
          useProjectWorkspace: false,
          adapterConfig: { model: "gpt-5.4", maxTurns: 50 },
        },
      },
      [],
    );
    const customOnlyChanges = computeRoutineFieldChanges(rev2, rev3, {});
    expect(customOnlyChanges).toContainEqual({
      key: "assigneeAdapterOverrides",
      label: "Model & effort",
      kind: "assignee",
      before: "gpt-5.4 · +1 custom setting · no project workspace",
      after: "gpt-5.4 · +1 custom setting · no project workspace (updated)",
    });
  });
});
