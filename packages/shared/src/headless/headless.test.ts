import { describe, expect, it } from "vitest";
import {
  AGENT_IDENTITY_POLICIES,
  applyKvLabelMutation,
  assertSafeRegexPattern,
  BOARD_EVENT_TYPES,
  BUILT_IN_COMPANY_SCHEMAS,
  canonicalizeJsonSchema,
  CHANNEL_PATH_REGEX,
  formatEventCursor,
  isReservedKvLabelKey,
  KV_LABEL_KEY_REGEX,
  KvLabelMutationSchema,
  matchesLabelFilter,
  normalizeChannelPath,
  OneLineAskSchema,
  OneLineConfirmSchema,
  parseDurationMs,
  parseEventCursor,
  parseLabelFilterExpr,
  parseSchemaRef,
  SCHEMA_REF_REGEX,
  SchedulePostSchema,
  splitMessageIntoTitleAndDescription,
  TaskClaimRequestSchema,
  TaskCompleteSchema,
  TaskFailSchema,
  TaskRenewSchema,
  validateAgainstJsonSchema,
  validateAndSortBatchPlan,
} from "./index.js";

describe("headless contracts", () => {
  it("defines agent identity policies", () => {
    expect(AGENT_IDENTITY_POLICIES).toEqual([
      "open_local_profiles",
      "delegated_profiles",
      "strict_agent_keys",
    ]);
  });

  it("normalizes exact and subtree channel paths", () => {
    expect(CHANNEL_PATH_REGEX.test("build/auth")).toBe(true);
    expect(CHANNEL_PATH_REGEX.test("Build/Auth")).toBe(false);

    expect(normalizeChannelPath("build/auth")).toEqual({
      path: "build/auth",
      isSubtreePrefix: false,
    });
    expect(normalizeChannelPath(" #Build/Auth/ ")).toEqual({
      path: "build/auth",
      isSubtreePrefix: true,
    });
    expect(() =>
      normalizeChannelPath("build/", { allowSubtreePrefix: false }),
    ).toThrow(/trailing '\/'/);
    expect(() => normalizeChannelPath("build//auth")).toThrow();
    expect(() => normalizeChannelPath("-bad")).toThrow();
  });

  it("parses and validates kv_labels and CAS mutations", () => {
    expect(KV_LABEL_KEY_REGEX.test("paperclip.pr")).toBe(true);
    expect(isReservedKvLabelKey("paperclip.pr")).toBe(true);
    expect(isReservedKvLabelKey("stage")).toBe(false);

    expect(parseLabelFilterExpr("pr")).toEqual({ kind: "exists", key: "pr" });
    expect(parseLabelFilterExpr("stage=review")).toEqual({
      kind: "equals",
      key: "stage",
      value: "review",
    });
    expect(parseLabelFilterExpr("stage=open|review")).toEqual({
      kind: "in",
      key: "stage",
      values: ["open", "review"],
    });
    expect(() => parseLabelFilterExpr("BadKey=1")).toThrow();
    expect(() => parseLabelFilterExpr("stage=")).toThrow();

    expect(matchesLabelFilter({ stage: "review" }, [], "stage=open|review")).toBe(true);
    expect(matchesLabelFilter({}, ["bug"], "bug")).toBe(true);

    expect(
      KvLabelMutationSchema.safeParse({ set: { "paperclip.pr": "1" } }).success,
    ).toBe(false);

    const casOk = applyKvLabelMutation(
      { triage: "new" },
      { set: { triage: "investigating", reviewer: "fx" }, if: { triage: "new", reviewer: null } },
    );
    expect(casOk).toEqual({
      ok: true,
      labels: { triage: "investigating", reviewer: "fx" },
    });

    const casConflict = applyKvLabelMutation(
      { triage: "done", reviewer: "alice" },
      { set: { triage: "investigating" }, if: { triage: "new", reviewer: null } },
    );
    expect(casConflict).toEqual({
      ok: false,
      error: "label_conflict",
      conflictingKeys: ["triage", "reviewer"],
    });

    // Empty-string tag representation in unified kv_labels
    const tagCas = applyKvLabelMutation(
      { stage: "verified" },
      { set: { bug: "", "needs-review": "" }, if: { bug: null } },
    );
    expect(tagCas).toEqual({
      ok: true,
      labels: { stage: "verified", bug: "", "needs-review": "" },
    });
    expect(matchesLabelFilter({ bug: "", stage: "verified" }, [], "bug")).toBe(true);
  });

  it("merges legacy tags into kv_labels keeping valued KV entries on collision and maps Asana swatches", async () => {
    const {
      extractTagLabelsFromKvLabels,
      mergeLegacyLabelsIntoKvLabels,
      normalizeLabelNameToKvKey,
      resolveAsanaLabelSwatch,
    } = await import("../unified-labels.js");
    const { createIssueLabelSchema, updateIssueLabelSchema } = await import(
      "../validators/issue.js"
    );

    expect(normalizeLabelNameToKvKey("Needs Review")).toBe("needs-review");
    expect(normalizeLabelNameToKvKey("paperclip.internal")).toBe("tag-internal");

    const merged = mergeLegacyLabelsIntoKvLabels(
      { stage: "verified", env: "staging" },
      [{ name: "Bug" }, { name: "Needs Review" }, { name: "stage" }],
    );
    expect(merged).toEqual({
      bug: "",
      "needs-review": "",
      stage: "verified",
      env: "staging",
    });
    expect(extractTagLabelsFromKvLabels(merged)).toEqual(["bug", "needs-review"]);

    expect(resolveAsanaLabelSwatch("emerald")?.hex).toBe("#2aa876");
    expect(resolveAsanaLabelSwatch("#6366f1")?.id).toBe("indigo");

    const createdSwatchLabel = createIssueLabelSchema.parse({
      labelKey: "stage",
      labelValue: "verified",
      color: "emerald",
    });
    expect(createdSwatchLabel.color).toBe("#2aa876");
    expect(updateIssueLabelSchema.parse({ color: "coral" }).color).toBe("#e8554e");
  });

  it("validates built-in schemas and lightweight JSON Schema subset", () => {
    expect(SCHEMA_REF_REGEX.test("security-finding@1")).toBe(true);
    expect(parseSchemaRef("security-finding@2")).toEqual({
      name: "security-finding",
      version: 2,
      ref: "security-finding@2",
    });
    expect(() => parseSchemaRef("bad@0")).toThrow();

    expect(BUILT_IN_COMPANY_SCHEMAS.map((s) => s.ref)).toEqual([
      "git-commit@1",
      "pull-request@1",
      "test-report@1",
      "finding@1",
    ]);

    const findingSchema = BUILT_IN_COMPANY_SCHEMAS.find(
      (s) => s.ref === "finding@1",
    )!.jsonSchema;
    expect(
      validateAgainstJsonSchema(findingSchema, {
        severity: "high",
        title: "Unescaped SQL",
        line: 42,
      }),
    ).toEqual({ valid: true, errors: [] });

    const invalidFinding = validateAgainstJsonSchema(findingSchema, {
      severity: "extreme",
      title: "",
      line: 0,
    });
    expect(invalidFinding.valid).toBe(false);
    expect(invalidFinding.errors.length).toBeGreaterThanOrEqual(3);

    const strictSchema = {
      type: "object",
      required: ["items"],
      additionalProperties: false,
      properties: {
        items: {
          type: "array",
          items: { type: "string", minLength: 2, maxLength: 5, pattern: "^[a-z]+$" },
        },
        score: { type: "number", minimum: 0, maximum: 10 },
      },
    };
    expect(
      validateAgainstJsonSchema(strictSchema, {
        items: ["ok", "valid"],
        score: 5,
      }).valid,
    ).toBe(true);
    expect(
      validateAgainstJsonSchema(strictSchema, {
        items: ["a", "123456"],
        score: 11,
        extra: true,
      }).errors.length,
    ).toBe(5);

    expect(canonicalizeJsonSchema({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalizeJsonSchema({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });

  it("topologically sorts batch plans, rejects cycles/duplicates/unknown keys, and resolves projectId", () => {
    const validPlan = validateAndSortBatchPlan({
      channel: "build/checkout",
      projectId: "web-app",
      idempotencyKey: "plan-1",
      tasks: [
        {
          key: "review",
          projectId: null,
          title: "Review changes",
          needs: ["patch", { key: "audit-api" }, "PAP-10"],
          resultSchema: "finding@1",
        },
        {
          key: "patch",
          title: "Patch auth",
          labels: { role: "worker" },
        },
        {
          key: "audit-api",
          projectId: "api-server",
          text: "# Audit API\nCheck all callers",
        },
      ],
    });

    expect(validPlan.ok).toBe(true);
    if (validPlan.ok) {
      expect(validPlan.tasks.map((t) => t.key)).toEqual([
        "patch",
        "audit-api",
        "review",
      ]);
      expect(validPlan.tasks[0]!.projectId).toBe("web-app");
      expect(validPlan.tasks[1]!.projectId).toBe("api-server");
      expect(validPlan.tasks[1]!.title).toBe("Audit API");
      expect(validPlan.tasks[1]!.description).toBe("# Audit API\nCheck all callers");
      expect(validPlan.tasks[2]!.projectId).toBeNull();
      expect(validPlan.tasks[2]!.localNeeds).toEqual(["patch", "audit-api"]);
      expect(validPlan.tasks[2]!.externalNeeds).toEqual(["PAP-10"]);
    }

    const dup = validateAndSortBatchPlan({
      tasks: [
        { key: "a", title: "One" },
        { key: "a", title: "Two" },
      ],
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.code).toBe("duplicate_task_key");
      expect(dup.duplicateKeys).toEqual(["a"]);
    }

    const unknown = validateAndSortBatchPlan({
      tasks: [{ key: "a", title: "One", needs: ["missing-key"] }],
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.code).toBe("unknown_dependency_key");
    }

    const cycle = validateAndSortBatchPlan({
      tasks: [
        { key: "a", title: "A", needs: ["b"] },
        { key: "b", title: "B", needs: ["a"] },
        { key: "c", title: "C" },
      ],
    });
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) {
      expect(cycle.code).toBe("cyclic_dependencies");
      expect(cycle.cycleKeys).toEqual(["a", "b"]);
    }
  });

  it("splits single-text messages into title and description per Plan 02 §5.2", () => {
    expect(splitMessageIntoTitleAndDescription("web@a1b2c3 is live")).toEqual({
      title: "web@a1b2c3 is live",
      description: null,
    });
    expect(splitMessageIntoTitleAndDescription("# Deploy summary")).toEqual({
      title: "Deploy summary",
      description: null,
    });
    expect(
      splitMessageIntoTitleAndDescription("## Incident\nDetails on line 2"),
    ).toEqual({
      title: "Incident",
      description: "## Incident\nDetails on line 2",
    });

    const longLine = "a ".repeat(80).trim();
    const longRes = splitMessageIntoTitleAndDescription(longLine);
    expect(longRes.title.length).toBeLessThanOrEqual(120);
    expect(longRes.title.endsWith("…")).toBe(true);
    expect(longRes.description).toBe(longLine);

    expect(
      splitMessageIntoTitleAndDescription("   ", "[security-finding@1]"),
    ).toEqual({
      title: "[security-finding@1]",
      description: null,
    });
  });

  it("parses durations, event cursors, and lease/interaction schemas", () => {
    expect(parseDurationMs("30s")).toBe(30_000);
    expect(parseDurationMs("5m")).toBe(300_000);
    expect(parseDurationMs("2h")).toBe(7_200_000);
    expect(parseDurationMs("7d")).toBe(604_800_000);
    expect(parseDurationMs(1250)).toBe(1250);
    expect(() => parseDurationMs("forever")).toThrow();

    expect(formatEventCursor(42)).toBe("evt_42");
    expect(parseEventCursor("evt_42")).toBe(42);
    expect(parseEventCursor("bad")).toBeNull();
    expect(BOARD_EVENT_TYPES).toContain("task.completed");
    expect(BOARD_EVENT_TYPES).toContain("interaction.resolved");

    expect(TaskClaimRequestSchema.safeParse({ ready: true, lease: "5m" }).success).toBe(true);
    expect(TaskRenewSchema.safeParse({ lease: "5m" }).success).toBe(true);
    expect(TaskCompleteSchema.safeParse({ data: { passed: true } }).success).toBe(true);
    expect(TaskFailSchema.safeParse({ reason: "OOM", requeue: true }).success).toBe(true);
    expect(OneLineAskSchema.safeParse({ question: "Proceed?", choices: ["yes", "no"] }).success).toBe(true);
    expect(OneLineConfirmSchema.safeParse({ prompt: "Drop column?", humanOnly: true }).success).toBe(true);
    expect(SchedulePostSchema.safeParse({ target: "deploys", message: "Ping", in: "5m" }).success).toBe(true);
    expect(SchedulePostSchema.safeParse({ target: "deploys", message: "Missing timing" }).success).toBe(false);
  });

  it("rejects catastrophic or overly complex regex patterns in JSON schemas", () => {
    expect(() => assertSafeRegexPattern("^[a-z0-9_-]+$")).not.toThrow();
    expect(() => assertSafeRegexPattern("^(foo|bar)?$")).not.toThrow();
    expect(() => assertSafeRegexPattern("^(?:ab)+$")).not.toThrow();
    expect(() => assertSafeRegexPattern("^(red|blue)+$")).not.toThrow();
    expect(() => assertSafeRegexPattern("(?<kind>foo|bar)*")).not.toThrow();
    expect(() => assertSafeRegexPattern("^(a+)+$")).toThrow();
    expect(() => assertSafeRegexPattern("^(a.|.a)+$")).toThrow();
    expect(() => assertSafeRegexPattern("(a|a)+")).toThrow();
    expect(() => assertSafeRegexPattern("(ab|ac)+")).toThrow();
    expect(() => assertSafeRegexPattern("(|a)+")).toThrow();
    expect(() => assertSafeRegexPattern("(a)\\1+")).toThrow();
    expect(() => assertSafeRegexPattern("(?=a)a")).toThrow();

    const validation = validateAgainstJsonSchema(
      { type: "string", pattern: "^(a+)+$" },
      "aaaaaaaaaaaaaaaaaaaa!",
    );
    expect(validation.valid).toBe(false);
  });
});
