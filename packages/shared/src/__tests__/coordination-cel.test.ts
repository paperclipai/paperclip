import { describe, expect, it } from "vitest";
import {
  CoordinationCelValidationError,
  evaluateCelBoolean,
  evaluateCoordinationPredicate,
  extractRequirementWatchDescriptors,
  humanizeRequirementRule,
  humanizeRoutineEventTrigger,
  inspectAndValidateCelExpression,
  segmentsToPlainText,
  type CanonicalIssueView,
  type CanonicalRecordView,
  type CoordinationPredicate,
  type PredicateEvaluationContext,
  upsertRequirementSchema,
} from "../index.js";

function makeRecord(overrides: Partial<CanonicalRecordView> = {}): CanonicalRecordView {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    databaseId: "22222222-2222-4222-8222-222222222222",
    databasePath: "campaigns",
    recordKey: "CMP-1",
    title: "GitHub Review Bots",
    hasBody: true,
    bodyRevision: 3,
    bodyLength: 820,
    generation: 2,
    createdAt: "2026-12-14T10:00:00.000Z",
    updatedAt: "2026-12-14T11:00:00.000Z",
    props: {
      status: "drafting",
      statusGroup: "in_progress",
      target_waves: 3,
    },
    ...overrides,
  };
}

function makeEvalContext(overrides: Partial<PredicateEvaluationContext> = {}): PredicateEvaluationContext {
  const subjectRecord = overrides.subjectRecord ?? makeRecord();
  return {
    now: new Date("2026-12-14T12:00:00.000Z"),
    subjectRecord,
    scopeFinalized: true,
    resolveRecord: async (recordId) => ({
      record: recordId === subjectRecord.id ? subjectRecord : null,
      relations: {},
    }),
    resolveCollection: async () => [],
    resolveIssue: async () => null,
    resolveRecordRequirement: async () => null,
    ...overrides,
  };
}

describe("coordination CEL & predicate engine", () => {
  it("validates CEL expressions and extracts referenced relation and property keys", () => {
    const inspected = inspectAndValidateCelExpression(
      'r.props.status == "published" && rel.script != null && rel.script.props.stage == "approved" && nonEmpty(r.title)',
    );
    expect(inspected.referencedRelationKeys).toEqual(["script"]);
    expect(inspected.referencedPropertyKeys).toEqual(["status"]);
    expect(inspected.depth).toBeLessThanOrEqual(24);
    expect(inspected.nodeCount).toBeLessThanOrEqual(256);

    expect(() =>
      inspectAndValidateCelExpression('r.title.matches("^(a|aa)+$")'),
    ).toThrow(CoordinationCelValidationError);
    expect(() => inspectAndValidateCelExpression("unknownFn(r.title)")).toThrow(
      CoordinationCelValidationError,
    );
    expect(() => inspectAndValidateCelExpression("r.title.unknownMethod()")).toThrow(
      CoordinationCelValidationError,
    );
    expect(() => inspectAndValidateCelExpression("1 + 2")).toThrow(
      CoordinationCelValidationError,
    );
  });

  it("rejects empty, malformed, deeply nested, or non-boolean CEL expressions", () => {
    expect(() => inspectAndValidateCelExpression("   ")).toThrow(CoordinationCelValidationError);
    expect(() => inspectAndValidateCelExpression("r.props.status ===")).toThrow(
      CoordinationCelValidationError,
    );

    const deepExpr = `${"(".repeat(30)}true${")".repeat(30)}`;
    // Note: parser folds simple parens, so build real nested unary negations
    const deepAstExpr = `${"!".repeat(26)}true`;
    expect(() => inspectAndValidateCelExpression(deepAstExpr)).toThrow(/maximum AST depth/);
    expect(deepExpr.length).toBeGreaterThan(0);

    expect(() => evaluateCelBoolean("r.title", { r: makeRecord() })).toThrow(
      /must evaluate to boolean/,
    );
  });

  it("validates upsertRequirementSchema and catches invalid CEL at schema parse time", () => {
    const bad = upsertRequirementSchema.safeParse({
      key: "assets-ready",
      title: "Deliverables ready",
      kind: "state",
      blocksWhenCel: 'r.props.status == "published"',
      predicate: {
        kind: "record",
        recordId: "self",
        cel: "r.props.status == ",
      },
    });
    expect(bad.success).toBe(false);

    const good = upsertRequirementSchema.safeParse({
      key: "brief-signoff",
      title: "Messaging brief sign-off",
      kind: "quality",
      strength: "required",
      blocksWhenCel: 'r.props.status in ["in_production", "published"]',
      reviewConfig: {
        reviewerKind: "human",
        reviewerUserId: "user-maya",
        invalidateOnChange: { body: true, columns: ["positioning"] },
      },
    });
    expect(good.success).toBe(true);
  });

  it("evaluates record, collection (including requireScopeFinalized), task, requirement, time, and combinator predicates", async () => {
    const subject = makeRecord({
      props: { status: "ready", statusGroup: "done", min_assets: 2 },
    });
    const asset1 = makeRecord({
      id: "33333333-3333-4333-8333-333333333331",
      title: "Launch Post",
      props: { status: "published", statusGroup: "done" },
    });
    const asset2 = makeRecord({
      id: "33333333-3333-4333-8333-333333333332",
      title: "Demo Video",
      props: { status: "drafting", statusGroup: "in_progress" },
    });

    const collectionPred: CoordinationPredicate = {
      kind: "collection",
      source: { kind: "relation", fromRecordId: "self", columnKey: "deliverables" },
      requireScopeFinalized: true,
      cel: 'count >= 2 && rows.all(a, a.props.statusGroup == "done")',
    };

    // Unfinalized scope cannot pass even if items match
    const openScopeRes = await evaluateCoordinationPredicate(
      collectionPred,
      makeEvalContext({
        subjectRecord: subject,
        scopeFinalized: false,
        resolveCollection: async () => [asset1, { ...asset2, props: { status: "published", statusGroup: "done" } }],
      }),
    );
    expect(openScopeRes.satisfied).toBe(false);
    expect(openScopeRes.progressLabel).toContain("Scope open");

    // Finalized scope with 1 unfinished item fails with progress
    const partialRes = await evaluateCoordinationPredicate(
      collectionPred,
      makeEvalContext({
        subjectRecord: subject,
        scopeFinalized: true,
        resolveCollection: async () => [asset1, asset2],
      }),
    );
    expect(partialRes.satisfied).toBe(false);
    expect(partialRes.progressLabel).toBe("1 of 2 ready · Scope locked");

    // Finalized scope with all done passes
    const fullRes = await evaluateCoordinationPredicate(
      collectionPred,
      makeEvalContext({
        subjectRecord: subject,
        scopeFinalized: true,
        resolveCollection: async () => [
          asset1,
          { ...asset2, props: { status: "published", statusGroup: "done" } },
        ],
      }),
    );
    expect(fullRes.satisfied).toBe(true);

    // Time predicate after upstream requirement computes exact nextEvalAt deadline
    const upstreamReqId = "44444444-4444-4444-8444-444444444444";
    const issueId = "55555555-5555-4555-8555-555555555555";
    const compositePred: CoordinationPredicate = {
      kind: "all",
      predicates: [
        { kind: "record", recordId: "self", cel: 'r.props.status == "ready" && r.hasBody' },
        { kind: "task", issueId },
        {
          kind: "time",
          afterRequirement: {
            recordRequirementId: upstreamReqId,
            delaySeconds: 7200, // 2 hours
          },
        },
      ],
    };

    const waitingTimeRes = await evaluateCoordinationPredicate(
      compositePred,
      makeEvalContext({
        now: new Date("2026-12-14T12:00:00.000Z"),
        subjectRecord: subject,
        resolveIssue: async (): Promise<CanonicalIssueView> => ({
          id: issueId,
          identifier: "PAP-42",
          title: "Verify links",
          status: "done",
          assigneeAgentId: null,
        }),
        resolveRecordRequirement: async () => ({
          outcome: "met",
          resolvedAt: new Date("2026-12-14T11:00:00.000Z"),
          title: "Launch live",
        }),
      }),
    );
    expect(waitingTimeRes.satisfied).toBe(false);
    expect(waitingTimeRes.nextEvalAt?.toISOString()).toBe("2026-12-14T13:00:00.000Z");

    const openedTimeRes = await evaluateCoordinationPredicate(
      compositePred,
      makeEvalContext({
        now: new Date("2026-12-14T13:05:00.000Z"),
        subjectRecord: subject,
        resolveIssue: async (): Promise<CanonicalIssueView> => ({
          id: issueId,
          identifier: "PAP-42",
          title: "Verify links",
          status: "done",
          assigneeAgentId: null,
        }),
        resolveRecordRequirement: async () => ({
          outcome: "met",
          resolvedAt: new Date("2026-12-14T11:00:00.000Z"),
          title: "Launch live",
        }),
      }),
    );
    expect(openedTimeRes.satisfied).toBe(true);
    expect(openedTimeRes.nextEvalAt).toBeNull();

    // Closing time window: not(time(notBefore: T)) preserves nextEvalAt through negation and surrounding all()
    const closingWindowPred: CoordinationPredicate = {
      kind: "all",
      predicates: [
        {
          kind: "not",
          predicate: {
            kind: "time",
            notBefore: "2026-12-14T18:00:00.000Z",
          },
        },
      ],
    };
    const beforeClose = await evaluateCoordinationPredicate(
      closingWindowPred,
      makeEvalContext({ now: new Date("2026-12-14T16:00:00.000Z"), subjectRecord: subject }),
    );
    expect(beforeClose.satisfied).toBe(true);
    expect(beforeClose.nextEvalAt?.toISOString()).toBe("2026-12-14T18:00:00.000Z");

    const afterClose = await evaluateCoordinationPredicate(
      closingWindowPred,
      makeEvalContext({ now: new Date("2026-12-14T18:01:00.000Z"), subjectRecord: subject }),
    );
    expect(afterClose.satisfied).toBe(false);
    expect(afterClose.nextEvalAt).toBeNull();
  });

  it("extracts reverse-watch descriptors and humanizes rules without leaking raw CEL", () => {
    const subjectId = "11111111-1111-4111-8111-111111111111";
    const pred: CoordinationPredicate = {
      kind: "all",
      predicates: [
        {
          kind: "collection",
          source: { kind: "relation", fromRecordId: "self", columnKey: "deliverables" },
          requireScopeFinalized: true,
          cel: 'count >= 1 && rows.all(a, a.props.status == "approved")',
        },
        {
          kind: "record",
          recordId: "self",
          cel: 'rel.owner_campaign.props.status == "active"',
        },
      ],
    };

    const watches = extractRequirementWatchDescriptors({
      subjectRecordId: subjectId,
      predicate: pred,
      reviewConfig: null,
      blocksWhenCel: 'r.props.status == "published"',
    });
    expect(watches).toEqual(
      expect.arrayContaining([
        { watchKind: "record", recordId: subjectId },
        { watchKind: "relation", recordId: subjectId, relationColumnKey: "deliverables" },
        { watchKind: "relation", recordId: subjectId, relationColumnKey: "owner_campaign" },
      ]),
    );

    const humanized = humanizeRequirementRule({
      kind: "quality",
      strength: "required",
      databaseName: "Campaigns",
      databaseSingularName: "Campaign",
      databasePath: "campaigns",
      blocksWhenCel: 'r.props.status in ["in_production", "published"]',
      predicate: pred,
      reviewConfig: {
        reviewerKind: "human",
        reviewerUserId: "user-maya",
        invalidateOnChange: { body: true, columns: ["positioning"] },
      },
      reviewerLabel: "Maya (Human)",
    });

    expect(humanized.humanRuleSummary).not.toContain("r.props.");
    expect(humanized.humanRuleSummary).toContain("Blocks Campaign");
    expect(humanized.structuredRule.recheckLine).toBeDefined();
    expect(segmentsToPlainText(humanized.structuredRule.recheckLine!)).toContain(
      "Marks approval Stale whenever Markdown page or positioning changes after sign-off",
    );

    const triggerHuman = humanizeRoutineEventTrigger({
      kind: "record_event",
      databaseName: "Demo Scripts",
      databasePath: "demo-scripts",
      eventTypes: ["created", "updated"],
      enteredCel: 'r.props.status == "approved"',
      batchWindowSeconds: 30,
    });
    expect(triggerHuman.humanSummary).toBe(
      "Runs when a record in Demo Scripts enters stage Approved · batches bursts for 30s",
    );
    expect(triggerHuman.humanSummary).not.toContain("r.props");

    // Compound && / || and negated ! expressions preserve every condition without truncation
    const compound = humanizeRequirementRule({
      kind: "state",
      strength: "required",
      databaseName: "Campaigns",
      databaseSingularName: "Campaign",
      databasePath: "campaigns",
      blocksWhenCel: '!(r.props.status == "draft") && r.props.tier == "marquee"',
      predicate: {
        kind: "record",
        recordId: "self",
        cel: 'r.props.status == "published" && r.props.tier == "marquee"',
      },
      reviewConfig: null,
    });
    expect(compound.humanRuleSummary).toContain("Published");
    expect(compound.humanRuleSummary).toContain("and");
    expect(compound.humanRuleSummary).toContain("tier");
    expect(compound.humanRuleSummary).toContain("Marquee");
    expect(segmentsToPlainText(compound.structuredRule.gateLine)).toContain("not");
    expect(segmentsToPlainText(compound.structuredRule.gateLine)).toContain("Draft");
    expect(segmentsToPlainText(compound.structuredRule.gateLine)).toContain("Marquee");

    // Static bracket relation/property access is extracted identically to dot access, while dynamic or bare rel is rejected
    const bracketInspected = inspectAndValidateCelExpression(
      'rel["assets"].all(a, a.props.statusGroup == "done") && r.props["tier"] == "marquee"',
    );
    expect(bracketInspected.referencedRelationKeys).toEqual(["assets"]);
    expect(bracketInspected.referencedPropertyKeys).toEqual(["tier"]);
    expect(() => inspectAndValidateCelExpression("rel[dynamicKey].size() > 0")).toThrow(
      CoordinationCelValidationError,
    );
    expect(() => inspectAndValidateCelExpression("r.props[dynamicKey] == 1")).toThrow(
      CoordinationCelValidationError,
    );
    expect(() => inspectAndValidateCelExpression("size(rel) > 0")).toThrow(
      CoordinationCelValidationError,
    );
  });

  it("enforces an aggregate predicate node budget on nested combinator trees and deduplicates resolveRecord calls", async () => {
    const { coordinationPredicateSchema, evaluateCoordinationPredicate, validateCoordinationPredicate } = await import(
      "../index.js"
    );
    const leaf = { kind: "record" as const, recordId: "self" as const, cel: "r.hasBody" };
    const level1 = { kind: "all" as const, predicates: Array.from({ length: 32 }, () => leaf) };
    const level2 = { kind: "all" as const, predicates: Array.from({ length: 32 }, () => level1) };
    const level3 = { kind: "all" as const, predicates: Array.from({ length: 32 }, () => level2) };

    expect(() => validateCoordinationPredicate(level3)).toThrow(/total nodes|serialized size/);
    expect(coordinationPredicateSchema.safeParse(level2).success).toBe(false);

    let resolveRecordCalls = 0;
    const subjectRecord = {
      id: "00000000-0000-0000-0000-000000000001",
      databaseId: "00000000-0000-0000-0000-000000000002",
      databasePath: "ops/items",
      recordKey: "item-1",
      title: "Item 1",
      hasBody: true,
      bodyRevision: 1,
      bodyLength: 10,
      generation: 1,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
      props: { status: "done" },
    };
    const evalRes = await evaluateCoordinationPredicate(
      {
        kind: "all",
        predicates: [
          { kind: "record", recordId: "self", cel: "r.hasBody" },
          { kind: "record", recordId: "self", cel: 'r.props.status == "done"' },
        ],
      },
      {
        now: new Date("2026-12-15T00:00:00.000Z"),
        subjectRecord,
        scopeFinalized: true,
        resolveRecord: async () => {
          resolveRecordCalls += 1;
          return { record: subjectRecord, relations: {} };
        },
        resolveCollection: async () => [],
        resolveIssue: async () => null,
        resolveRecordRequirement: async () => null,
      },
    );
    expect(evalRes.satisfied).toBe(true);
    expect(resolveRecordCalls).toBe(1);
  });
});
