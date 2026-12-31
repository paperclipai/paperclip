import { describe, expect, it } from "vitest";
import { INSTANCE_FEATURE_CATALOG, buildFeatureCatalogArtifact } from "./feature-catalog.js";
import {
  RECOMMEND_ROUTINE_TEMPLATE_DECISIONS,
  ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
  ROUTINE_TEMPLATE_ACTIVITY_GATE_POLICIES,
  ROUTINE_TEMPLATE_CATEGORIES,
  ROUTINE_TEMPLATE_DAYS_OF_WEEK,
  ROUTINE_TEMPLATE_FREQUENCIES,
  ROUTINE_TEMPLATE_HOURLY_INTERVALS,
  ROUTINE_TEMPLATE_ICONS,
} from "./types/routine-templates.js";
import {
  instanceExperimentalSettingsSchema,
  patchInstanceExperimentalSettingsSchema,
} from "./validators/instance.js";
import {
  acceptRoutineTemplateOfferSchema,
  createRoutineTemplateOfferSchema,
  createRoutineTemplateSchema,
  declineRoutineTemplateOfferSchema,
  installRoutineTemplateSchema,
  recommendRoutineTemplatePayloadSchema,
  recommendRoutineTemplateResultSchema,
  routineTemplateScheduleSchema,
} from "./validators/routine-templates.js";

describe("installable routines experimental toggle", () => {
  it("defaults enableInstallableRoutines to false on both cloud and self-hosted", () => {
    expect(INSTANCE_FEATURE_CATALOG.enableInstallableRoutines).toMatchObject({
      title: "Installable routines",
      tier: "managed",
      cloudDefault: false,
      selfHostedDefault: false,
    });
    expect(buildFeatureCatalogArtifact("2026.1224.0").features.enableInstallableRoutines).toEqual({
      tier: "managed",
    });

    expect(instanceExperimentalSettingsSchema.parse({}).enableInstallableRoutines).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({})).not.toHaveProperty("enableInstallableRoutines");
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableInstallableRoutines: true })).toEqual({
      enableInstallableRoutines: true,
    });
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableInstallableRoutines: false })).toEqual({
      enableInstallableRoutines: false,
    });
    expect(
      patchInstanceExperimentalSettingsSchema.safeParse({ enableInstallableRoutines: "true" }).success,
    ).toBe(false);
  });
});

describe("routine template shared contracts", () => {
  it("exports expected catalog constants", () => {
    expect(ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE).toBe("catalog_template");
    expect(ROUTINE_TEMPLATE_CATEGORIES).toEqual([
      "management",
      "coding",
      "chief-of-staff",
      "engineering",
      "quality-ops",
      "support",
      "community",
    ]);
    expect(ROUTINE_TEMPLATE_ICONS).toEqual([
      "sunrise",
      "git-pull-request",
      "flask-conical",
      "bug",
      "message-square",
      "life-buoy",
      "file-text",
      "repeat",
    ]);
    expect(ROUTINE_TEMPLATE_FREQUENCIES).toEqual([
      "hourly",
      "daily",
      "weekdays",
      "weekly",
      "monthly",
    ]);
    expect(ROUTINE_TEMPLATE_DAYS_OF_WEEK).toEqual([
      "sunday",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
    ]);
    expect(RECOMMEND_ROUTINE_TEMPLATE_DECISIONS).toEqual(["accepted", "declined"]);
    expect(ROUTINE_TEMPLATE_HOURLY_INTERVALS).toEqual([1, 2, 3, 4, 6, 8, 12, 24]);
    expect(ROUTINE_TEMPLATE_ACTIVITY_GATE_POLICIES).toEqual(["always", "require_external_activity"]);
  });

  it("validates routineTemplateScheduleSchema across frequencies and rejects invalid fields", () => {
    expect(routineTemplateScheduleSchema.parse({ frequency: "hourly", minute: 0 })).toEqual({
      frequency: "hourly",
      minute: 0,
    });
    expect(routineTemplateScheduleSchema.parse({ frequency: "hourly", intervalHours: 6, minute: 0 })).toEqual({
      frequency: "hourly",
      intervalHours: 6,
      minute: 0,
    });
    expect(routineTemplateScheduleSchema.parse({ frequency: "weekdays", hour: 7, minute: 30 })).toEqual({
      frequency: "weekdays",
      hour: 7,
      minute: 30,
    });
    expect(
      routineTemplateScheduleSchema.parse({ frequency: "weekly", dayOfWeek: "monday", hour: 9, minute: 0 }),
    ).toEqual({
      frequency: "weekly",
      dayOfWeek: "monday",
      hour: 9,
      minute: 0,
    });
    expect(
      routineTemplateScheduleSchema.parse({ frequency: "monthly", dayOfMonth: 15, hour: 8, minute: 0 }),
    ).toEqual({
      frequency: "monthly",
      dayOfMonth: 15,
      hour: 8,
      minute: 0,
    });

    expect(() => routineTemplateScheduleSchema.parse({ frequency: "weekly", hour: 9 })).toThrow(
      "weekly schedule requires dayOfWeek",
    );
    expect(() => routineTemplateScheduleSchema.parse({ frequency: "monthly", hour: 9 })).toThrow(
      "monthly schedule requires dayOfMonth",
    );
    expect(routineTemplateScheduleSchema.safeParse({ frequency: "daily", hour: 24 }).success).toBe(false);
    expect(routineTemplateScheduleSchema.safeParse({ frequency: "daily", minute: 60 }).success).toBe(false);
    for (const validInterval of [1, 2, 3, 4, 6, 8, 12, 24]) {
      expect(
        routineTemplateScheduleSchema.safeParse({ frequency: "hourly", intervalHours: validInterval }).success,
      ).toBe(true);
    }
    for (const invalidInterval of [0, 5, 7, 9, 10, 15, 23, 25]) {
      expect(
        routineTemplateScheduleSchema.safeParse({ frequency: "hourly", intervalHours: invalidInterval }).success,
      ).toBe(false);
    }
    expect(routineTemplateScheduleSchema.safeParse({ frequency: "monthly", dayOfMonth: 29 }).success).toBe(false);
    expect(routineTemplateScheduleSchema.safeParse({ frequency: "daily", extra: true }).success).toBe(false);
  });

  it("validates installRoutineTemplateSchema and acceptRoutineTemplateOfferSchema", () => {
    const validInstall = {
      title: "Morning open loops",
      assigneeAgentId: "11111111-1111-4111-8111-111111111111",
      projectId: "22222222-2222-4222-8222-222222222222",
      schedule: { frequency: "weekdays" as const, hour: 7, minute: 30 },
      timezone: "America/Los_Angeles",
      setupValues: { github_author: "dotta", merge_mode: "comment_only" },
      instructions: "Review open loops every weekday morning.",
      startPaused: true,
    };

    expect(installRoutineTemplateSchema.parse({})).toEqual({});
    expect(installRoutineTemplateSchema.parse(validInstall)).toEqual(validInstall);
    expect(acceptRoutineTemplateOfferSchema.parse(validInstall)).toEqual(validInstall);

    expect(installRoutineTemplateSchema.parse({ assigneeAgentId: null, projectId: null })).toEqual({
      assigneeAgentId: null,
      projectId: null,
    });
    expect(installRoutineTemplateSchema.safeParse({ title: "   " }).success).toBe(false);
    expect(installRoutineTemplateSchema.safeParse({ assigneeAgentId: "not-a-uuid" }).success).toBe(false);
    expect(installRoutineTemplateSchema.safeParse({ unknownField: true }).success).toBe(false);
  });

  it("validates createRoutineTemplateOfferSchema and declineRoutineTemplateOfferSchema", () => {
    const offerInput = {
      templateRef: "paperclipai/routines/hourly-pr-followup",
      reason: "You asked me to keep an eye on your open PRs each hour.",
      title: "Hourly PR Follow-up",
      assigneeAgentId: "11111111-1111-4111-8111-111111111111",
      projectId: null,
      schedule: { frequency: "hourly" as const, minute: 0 },
      timezone: "UTC",
      setupValues: { github_author: "dotta" },
      customizedInstructions: "Check open PRs by dotta and fix failing CI.",
      idempotencyKey: "offer-pr-followup-1",
    };

    expect(createRoutineTemplateOfferSchema.parse(offerInput)).toEqual(offerInput);
    expect(
      createRoutineTemplateOfferSchema.parse({
        templateRef: "morning-open-loops",
        reason: "Great fit for daily triage.",
      }),
    ).toEqual({
      templateRef: "morning-open-loops",
      reason: "Great fit for daily triage.",
    });

    expect(createRoutineTemplateOfferSchema.safeParse({ templateRef: "", reason: "Needed" }).success).toBe(false);
    expect(createRoutineTemplateOfferSchema.safeParse({ templateRef: "slug", reason: "   " }).success).toBe(false);
    expect(
      createRoutineTemplateOfferSchema.safeParse({ templateRef: "slug", reason: "ok", unexpected: 1 }).success,
    ).toBe(false);

    expect(declineRoutineTemplateOfferSchema.parse({})).toEqual({});
    expect(declineRoutineTemplateOfferSchema.parse({ reason: "Already handled elsewhere" })).toEqual({
      reason: "Already handled elsewhere",
    });
    expect(declineRoutineTemplateOfferSchema.safeParse({ extra: true }).success).toBe(false);
  });

  it("validates recommendRoutineTemplatePayloadSchema and recommendRoutineTemplateResultSchema", () => {
    const payload = {
      version: 1 as const,
      templateKey: "paperclipai/routines/hourly-pr-followup",
      templateSlug: "hourly-pr-followup",
      templateName: "Hourly PR Follow-up",
      templateTagline: "Watch open pull requests and drive CI back to green.",
      category: "engineering" as const,
      icon: "git-pull-request" as const,
      reason: "Keeps your open PRs moving without manual babysitting.",
      recommendedTitle: "Hourly PR Follow-up",
      instructions: "Inspect open pull requests authored by dotta.",
      instructionTemplate: "Inspect open pull requests authored by {{github_author}}.",
      sampleOutput: "## PR Status\n- #123 green",
      schedule: { frequency: "hourly" as const, minute: 0 },
      cadenceLabel: "Every hour on the hour",
      timezone: "America/Los_Angeles",
      assigneeAgentId: "11111111-1111-4111-8111-111111111111",
      assigneeAgentName: "Eng Agent",
      projectId: "22222222-2222-4222-8222-222222222222",
      projectName: "Paperclip",
      requiredConnections: ["github"],
      optionalConnections: ["slack"],
      recommendedSkills: ["paperclipai/paperclip/pr-gardening"],
      setupFields: [
        {
          key: "github_author",
          label: "GitHub author",
          type: "text" as const,
          required: true,
          autoFillValue: "dotta",
        },
        {
          key: "merge_mode",
          label: "Merge mode",
          type: "select" as const,
          default: "comment_only",
          options: [
            { value: "comment_only", label: "Comment only" },
            { value: "auto_fix", label: "Push fixes" },
          ],
        },
      ],
      setupValues: { github_author: "dotta", merge_mode: "comment_only" },
      customized: true,
    };

    expect(recommendRoutineTemplatePayloadSchema.parse(payload)).toEqual(payload);
    expect(
      recommendRoutineTemplatePayloadSchema.parse({ ...payload, instructionTemplate: null }).instructionTemplate,
    ).toBeNull();
    const { instructionTemplate: _omitted, ...withoutTemplate } = payload;
    expect(recommendRoutineTemplatePayloadSchema.parse(withoutTemplate)).toEqual(withoutTemplate);

    const acceptedResult = {
      version: 1 as const,
      decision: "accepted" as const,
      routineId: "33333333-3333-4333-8333-333333333333",
      routineTitle: "Hourly PR Follow-up",
      cadenceLabel: "Every hour on the hour",
      timezone: "America/Los_Angeles",
      startPaused: false,
    };
    expect(recommendRoutineTemplateResultSchema.parse(acceptedResult)).toEqual(acceptedResult);

    const declinedResult = {
      version: 1 as const,
      decision: "declined" as const,
      reason: "Not needed right now",
    };
    expect(recommendRoutineTemplateResultSchema.parse(declinedResult)).toEqual(declinedResult);

    expect(
      recommendRoutineTemplateResultSchema.safeParse({ version: 1, decision: "unknown" }).success,
    ).toBe(false);
    expect(
      recommendRoutineTemplatePayloadSchema.safeParse({ ...payload, version: 2 }).success,
    ).toBe(false);
  });

  it("rejects setup field keys containing characters unsupported by placeholder rendering", () => {
    const base = {
      name: "Custom check",
      tagline: "Runs a custom check.",
      instructions: "Check {{repo.name}} and {{repo-branch}}.",
      defaultSchedule: { frequency: "daily" as const, hour: 9, minute: 0 },
    };

    expect(
      createRoutineTemplateSchema.safeParse({
        ...base,
        setupFields: [
          { key: "repo.name", label: "Repo name", required: true },
          { key: "repo-branch", label: "Branch" },
        ],
      }).success,
    ).toBe(true);

    expect(
      createRoutineTemplateSchema.safeParse({
        ...base,
        setupFields: [{ key: "repo:name", label: "Repo name", required: true }],
      }).success,
    ).toBe(false);

    expect(
      createRoutineTemplateSchema.safeParse({
        ...base,
        setupFields: [{ key: "repo name", label: "Repo name" }],
      }).success,
    ).toBe(false);
  });
});
