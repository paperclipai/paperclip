import {
  CelSyntaxError,
  CoordinationCelValidationError,
  MAX_COORDINATION_CEL_AST_DEPTH,
  MAX_COORDINATION_CEL_AST_NODES,
  MAX_COORDINATION_CEL_LENGTH,
  MAX_COORDINATION_PREDICATE_DEPTH,
  MAX_COORDINATION_PREDICATE_JSON_BYTES,
  MAX_COORDINATION_PREDICATE_NODES,
  collectCelChildNodes,
  evaluateCelAst,
  extractCelMemberChain,
  inspectAndValidateCelExpression,
  parseCelAst,
  validateCoordinationPredicate,
  type CelAstInspection,
  type CelAstNode,
} from "./coordination-cel-engine.js";
import type {
  CanonicalIssueView,
  CanonicalRecordView,
  CoordinationPredicate,
  CoordinationRuleSegment,
  RequirementInvalidateOnChange,
  RequirementKind,
  RequirementReviewConfig,
  RoutineEventTriggerKind,
  StructuredHumanRule,
} from "./types/coordination.js";

export {
  CoordinationCelValidationError,
  MAX_COORDINATION_CEL_AST_DEPTH,
  MAX_COORDINATION_CEL_AST_NODES,
  MAX_COORDINATION_CEL_LENGTH,
  MAX_COORDINATION_PREDICATE_DEPTH,
  MAX_COORDINATION_PREDICATE_JSON_BYTES,
  MAX_COORDINATION_PREDICATE_NODES,
  inspectAndValidateCelExpression,
  validateCoordinationPredicate,
  type CelAstInspection,
};

export function evaluateCelBoolean(expression: string, context: Record<string, unknown>): boolean {
  let ast: CelAstNode;
  try {
    ast = parseCelAst(expression.trim());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CoordinationCelValidationError(`Invalid CEL syntax: ${message}`);
  }
  const raw = evaluateCelAst(ast, context);
  if (typeof raw !== "boolean") {
    throw new CoordinationCelValidationError(
      `CEL expression must evaluate to boolean, received ${typeof raw}`,
    );
  }
  return raw;
}

export interface PredicateWatchDescriptor {
  watchKind: "record" | "relation" | "database" | "issue" | "record_requirement";
  recordId?: string;
  relationColumnKey?: string;
  databaseId?: string;
  issueId?: string;
  recordRequirementId?: string;
}

/**
 * Extracts deterministic reverse-watch descriptors from a Requirement's
 * predicate and `invalidateOnChange` review config for `coordination_dependency_edges`.
 */
export function extractRequirementWatchDescriptors(params: {
  subjectRecordId: string;
  predicate: CoordinationPredicate | null;
  reviewConfig: RequirementReviewConfig | null;
  blocksWhenCel?: string | null;
}): PredicateWatchDescriptor[] {
  const out: PredicateWatchDescriptor[] = [];
  const seen = new Set<string>();
  const push = (desc: PredicateWatchDescriptor) => {
    const key = JSON.stringify(desc);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(desc);
    }
  };

  // Always watch the subject record itself for gate & review checks
  push({ watchKind: "record", recordId: params.subjectRecordId });

  if (params.blocksWhenCel) {
    const inspected = inspectAndValidateCelExpression(params.blocksWhenCel);
    for (const relKey of inspected.referencedRelationKeys) {
      push({ watchKind: "relation", recordId: params.subjectRecordId, relationColumnKey: relKey });
    }
  }

  const visit = (pred: CoordinationPredicate) => {
    switch (pred.kind) {
      case "record": {
        const targetId = pred.recordId === "self" ? params.subjectRecordId : pred.recordId;
        push({ watchKind: "record", recordId: targetId });
        const inspected = inspectAndValidateCelExpression(pred.cel);
        for (const relKey of inspected.referencedRelationKeys) {
          push({ watchKind: "relation", recordId: targetId, relationColumnKey: relKey });
        }
        return;
      }
      case "collection": {
        if (pred.source.kind === "relation") {
          const fromId =
            pred.source.fromRecordId === "self" ? params.subjectRecordId : pred.source.fromRecordId;
          push({ watchKind: "record", recordId: fromId });
          push({ watchKind: "relation", recordId: fromId, relationColumnKey: pred.source.columnKey });
        } else {
          push({ watchKind: "database", databaseId: pred.source.databaseId });
        }
        return;
      }
      case "task":
        push({ watchKind: "issue", issueId: pred.issueId });
        return;
      case "requirement":
        push({ watchKind: "record_requirement", recordRequirementId: pred.recordRequirementId });
        return;
      case "time":
        if (pred.afterRequirement) {
          push({
            watchKind: "record_requirement",
            recordRequirementId: pred.afterRequirement.recordRequirementId,
          });
        }
        return;
      case "all":
      case "any":
        pred.predicates.forEach(visit);
        return;
      case "not":
        visit(pred.predicate);
        return;
    }
  };

  if (params.predicate) {
    visit(params.predicate);
  }

  return out;
}

export interface PredicateEvaluationContext {
  now: Date;
  subjectRecord: CanonicalRecordView;
  scopeFinalized: boolean;
  resolveRecord: (
    recordId: string,
    referencedRelationKeys?: readonly string[],
  ) => Promise<{
    record: CanonicalRecordView | null;
    relations: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
  }>;
  resolveCollection: (
    source: Extract<CoordinationPredicate, { kind: "collection" }>["source"],
  ) => Promise<CanonicalRecordView[]>;
  resolveIssue: (issueId: string) => Promise<CanonicalIssueView | null>;
  resolveRecordRequirement: (recordRequirementId: string) => Promise<{
    outcome: "unmet" | "met" | "waived" | "not_applicable";
    resolvedAt: Date | null;
    title: string;
  } | null>;
}

export interface PredicateEvaluationResult {
  satisfied: boolean;
  reason: string;
  progressLabel: string | null;
  nextEvalAt: Date | null;
}

function minDate(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

interface PredicateEvaluationState {
  nodes: number;
  recordCache: Map<string, ReturnType<PredicateEvaluationContext["resolveRecord"]>>;
}

export async function evaluateCoordinationPredicate(
  predicate: CoordinationPredicate,
  ctx: PredicateEvaluationContext,
  state?: PredicateEvaluationState,
): Promise<PredicateEvaluationResult> {
  const evalState = state ?? { nodes: 0, recordCache: new Map() };
  evalState.nodes += 1;
  if (evalState.nodes > MAX_COORDINATION_PREDICATE_NODES) {
    throw new CoordinationCelValidationError(
      `Predicate exceeds maximum of ${MAX_COORDINATION_PREDICATE_NODES} total nodes`,
    );
  }
  const nowIso = ctx.now.toISOString();

  switch (predicate.kind) {
    case "record": {
      const targetId = predicate.recordId === "self" ? ctx.subjectRecord.id : predicate.recordId;
      const inspected = inspectAndValidateCelExpression(predicate.cel);
      const cacheKey = `${targetId}:${[...inspected.referencedRelationKeys].sort().join(",")}`;
      let pending = evalState.recordCache.get(cacheKey);
      if (!pending) {
        pending = ctx.resolveRecord(targetId, inspected.referencedRelationKeys);
        evalState.recordCache.set(cacheKey, pending);
      }
      const loaded = await pending;
      if (!loaded.record) {
        return {
          satisfied: false,
          reason: `Referenced record (${targetId}) was not found.`,
          progressLabel: null,
          nextEvalAt: null,
        };
      }
      const ok = evaluateCelBoolean(predicate.cel, {
        r: loaded.record,
        self: ctx.subjectRecord,
        rel: loaded.relations,
        now: nowIso,
      });
      return {
        satisfied: ok,
        reason: ok
          ? `${loaded.record.title} satisfies condition.`
          : `${loaded.record.title} does not yet satisfy condition.`,
        progressLabel: null,
        nextEvalAt: null,
      };
    }

    case "collection": {
      const rows = await ctx.resolveCollection(predicate.source);
      if (predicate.requireScopeFinalized && !ctx.scopeFinalized) {
        return {
          satisfied: false,
          reason: `Scope is not locked yet (${rows.length} linked ${rows.length === 1 ? "item" : "items"} so far).`,
          progressLabel: `${rows.length} linked · Scope open`,
          nextEvalAt: null,
        };
      }
      const ok = evaluateCelBoolean(predicate.cel, {
        rows,
        count: rows.length,
        self: ctx.subjectRecord,
        now: nowIso,
      });
      const doneLikeCount = rows.filter(
        (r) =>
          r.props.statusGroup === "done" ||
          r.props.status === "approved" ||
          r.props.status === "published" ||
          r.props.status === "completed",
      ).length;
      const progressLabel =
        rows.length > 0
          ? `${doneLikeCount} of ${rows.length} ready${predicate.requireScopeFinalized ? " · Scope locked" : ""}`
          : predicate.requireScopeFinalized
            ? "0 items · Scope locked"
            : null;
      return {
        satisfied: ok,
        reason: ok
          ? `All ${rows.length} collection items satisfy condition.`
          : `Waiting on linked items (${doneLikeCount} of ${rows.length} ready).`,
        progressLabel,
        nextEvalAt: null,
      };
    }

    case "task": {
      const issue = await ctx.resolveIssue(predicate.issueId);
      if (!issue) {
        return {
          satisfied: false,
          reason: "Linked task was not found.",
          progressLabel: null,
          nextEvalAt: null,
        };
      }
      const ok = predicate.cel
        ? evaluateCelBoolean(predicate.cel, { issue, task: issue, now: nowIso })
        : issue.status === "done";
      const label = issue.identifier ?? issue.title;
      return {
        satisfied: ok,
        reason: ok ? `Task ${label} is complete.` : `Waiting on task ${label} (${issue.status}).`,
        progressLabel: null,
        nextEvalAt: null,
      };
    }

    case "requirement": {
      const upstream = await ctx.resolveRecordRequirement(predicate.recordRequirementId);
      if (!upstream) {
        return {
          satisfied: false,
          reason: "Upstream requirement was not found.",
          progressLabel: null,
          nextEvalAt: null,
        };
      }
      const ok =
        upstream.outcome === "met" ||
        upstream.outcome === "waived" ||
        upstream.outcome === "not_applicable";
      return {
        satisfied: ok,
        reason: ok
          ? `${upstream.title} is satisfied.`
          : `Waiting on ${upstream.title}.`,
        progressLabel: null,
        nextEvalAt: null,
      };
    }

    case "time": {
      let targetTime: Date | null = null;
      if (predicate.notBefore) {
        targetTime = new Date(predicate.notBefore);
      }
      if (predicate.afterRequirement) {
        const upstream = await ctx.resolveRecordRequirement(
          predicate.afterRequirement.recordRequirementId,
        );
        if (
          !upstream ||
          upstream.outcome === "unmet" ||
          !upstream.resolvedAt
        ) {
          return {
            satisfied: false,
            reason: `Scheduled after ${upstream?.title ?? "upstream milestone"} completes.`,
            progressLabel: null,
            nextEvalAt: null,
          };
        }
        const delayed = new Date(
          upstream.resolvedAt.getTime() + predicate.afterRequirement.delaySeconds * 1000,
        );
        targetTime = targetTime && targetTime > delayed ? targetTime : delayed;
      }

      if (!targetTime) {
        return { satisfied: true, reason: "Time window open.", progressLabel: null, nextEvalAt: null };
      }

      if (ctx.now.getTime() >= targetTime.getTime()) {
        return {
          satisfied: true,
          reason: `Time window opened at ${targetTime.toISOString()}.`,
          progressLabel: null,
          nextEvalAt: null,
        };
      }

      return {
        satisfied: false,
        reason: `Opens at ${targetTime.toISOString()}.`,
        progressLabel: null,
        nextEvalAt: targetTime,
      };
    }

    case "all": {
      const results = await Promise.all(
        predicate.predicates.map((child) => evaluateCoordinationPredicate(child, ctx, evalState)),
      );
      const unmet = results.filter((r) => !r.satisfied);
      let nextEvalAt: Date | null = null;
      for (const res of results) nextEvalAt = minDate(nextEvalAt, res.nextEvalAt);
      if (unmet.length === 0) {
        return {
          satisfied: true, reason: "All conditions met.",
          progressLabel: results.find((r) => r.progressLabel)?.progressLabel ?? null, nextEvalAt,
        };
      }
      return {
        satisfied: false, reason: unmet.map((r) => r.reason).join(" "),
        progressLabel: unmet.find((r) => r.progressLabel)?.progressLabel ?? null, nextEvalAt,
      };
    }

    case "any": {
      const results = await Promise.all(
        predicate.predicates.map((child) => evaluateCoordinationPredicate(child, ctx, evalState)),
      );
      let nextEvalAt: Date | null = null;
      for (const res of results) nextEvalAt = minDate(nextEvalAt, res.nextEvalAt);
      const metOne = results.find((r) => r.satisfied);
      if (metOne) {
        return { satisfied: true, reason: metOne.reason, progressLabel: metOne.progressLabel, nextEvalAt };
      }
      return {
        satisfied: false, reason: results.map((r) => r.reason).join(" or "),
        progressLabel: results.find((r) => r.progressLabel)?.progressLabel ?? null, nextEvalAt,
      };
    }

    case "not": {
      const inner = await evaluateCoordinationPredicate(predicate.predicate, ctx, evalState);
      return {
        satisfied: !inner.satisfied,
        reason: !inner.satisfied ? "Exclusion condition holds." : "Excluded condition is currently active.",
        progressLabel: null,
        nextEvalAt: inner.nextEvalAt,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic Humanizer (CEL -> Visual Rule Tokens, Zero Raw CEL in UI)
// ---------------------------------------------------------------------------

function prettifyKeyLabel(rawKey: string): string {
  return rawKey
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim();
}

function inferStageTone(stageValue: string): "done" | "active" | "review" | "blocked" | "neutral" {
  const lower = stageValue.toLowerCase();
  if (["published", "approved", "completed", "done", "live", "filled"].includes(lower)) return "done";
  if (["review", "in_review", "pending_review", "verifying"].includes(lower)) return "review";
  if (["blocked", "stale", "rejected", "failed"].includes(lower)) return "blocked";
  if (["active", "drafting", "in_progress", "capturing", "proposed", "new"].includes(lower)) return "active";
  return "neutral";
}

function humanizeStageValue(raw: string): string {
  return raw
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function describeFieldChain(chain: string[]): { fieldName: string; isStageField: boolean } | null {
  if (chain.length === 0) return null;
  if (chain[0] === "count") {
    return { fieldName: "matching items", isStageField: false };
  }
  if ((chain[0] === "r" || chain[0] === "self" || chain[0]!.length <= 4) && chain[1] === "props" && chain[2]) {
    const propKey = chain[2];
    const isStageField = propKey === "status" || propKey === "stage" || propKey === "statusGroup";
    return { fieldName: prettifyKeyLabel(propKey), isStageField };
  }
  if ((chain[0] === "r" || chain[0] === "self" || chain[0]!.length <= 4) && chain[1] === "body") {
    return { fieldName: "page content", isStageField: false };
  }
  if ((chain[0] === "r" || chain[0] === "self" || chain[0]!.length <= 4) && chain[1] === "title") {
    return { fieldName: "title", isStageField: false };
  }
  if (chain[0] === "rel" && chain[1]) {
    return { fieldName: `linked ${prettifyKeyLabel(chain[1])}`, isStageField: false };
  }
  if (chain[0] === "rows") {
    return { fieldName: "collection items", isStageField: false };
  }
  return { fieldName: prettifyKeyLabel(chain[chain.length - 1]!), isStageField: false };
}

function humanizeComparisonOp(op: string): string {
  switch (op) {
    case "==":
      return "is";
    case "!=":
      return "is not";
    case ">=":
      return "is at least";
    case ">":
      return "is more than";
    case "<=":
      return "is at most";
    case "<":
      return "is less than";
    default:
      return op;
  }
}

function humanizeAstNode(node: CelAstNode): CoordinationRuleSegment[] | null {
  switch (node.kind) {
    case "literal": {
      if (node.value === true) return [{ kind: "text", text: "every record in this database" }];
      if (node.value === false) return [{ kind: "emphasis", text: "never" }];
      if (typeof node.value === "string") {
        return [
          {
            kind: "stage",
            label: humanizeStageValue(node.value),
            tone: inferStageTone(node.value),
          },
        ];
      }
      return [{ kind: "emphasis", text: String(node.value) }];
    }

    case "unary": {
      if (node.op === "!") {
        const inner = humanizeAstNode(node.operand);
        if (!inner) return null;
        return [{ kind: "emphasis", text: "not" }, ...inner];
      }
      if (node.op === "-" && node.operand.kind === "literal" && typeof node.operand.value === "number") {
        return [{ kind: "emphasis", text: String(-node.operand.value) }];
      }
      return null;
    }

    case "binary": {
      if (node.op === "&&" || node.op === "||") {
        const left = humanizeAstNode(node.left);
        const right = humanizeAstNode(node.right);
        if (!left || !right) return null;
        return [...left, { kind: "text", text: node.op === "&&" ? "and" : "or" }, ...right];
      }

      if (node.op === "in" && node.right.kind === "list") {
        const chain = extractCelMemberChain(node.left);
        const desc = chain ? describeFieldChain(chain) : null;
        if (!desc) return null;
        const segments: CoordinationRuleSegment[] = [
          { kind: "field", label: desc.fieldName },
          { kind: "text", text: "is one of" },
        ];
        node.right.elements.forEach((el, idx) => {
          if (idx > 0) segments.push({ kind: "text", text: "or" });
          if (el.kind === "literal" && typeof el.value === "string") {
            segments.push({
              kind: "stage",
              label: humanizeStageValue(el.value),
              tone: inferStageTone(el.value),
            });
          } else if (el.kind === "literal") {
            segments.push({ kind: "emphasis", text: String(el.value) });
          }
        });
        return segments;
      }

      if (["==", "!=", ">", ">=", "<", "<="].includes(node.op)) {
        // Count / size comparisons: count >= 3 or rows.filter(...).size() >= 2
        if (
          (node.left.kind === "id" && node.left.name === "count") ||
          (node.left.kind === "rcall" && node.left.method === "size") ||
          (node.left.kind === "call" && node.left.fn === "size")
        ) {
          if (node.right.kind === "literal" && typeof node.right.value === "number") {
            const num = node.right.value;
            const prefix =
              node.op === "=="
                ? `Exactly ${num}`
                : node.op === "!="
                  ? `Not ${num}`
                  : node.op === ">"
                    ? `More than ${num}`
                    : node.op === ">="
                      ? `At least ${num}`
                      : node.op === "<"
                        ? `Fewer than ${num}`
                        : `At most ${num}`;
            const segments: CoordinationRuleSegment[] = [
              { kind: "emphasis", text: `${prefix} ${num === 1 ? "item" : "items"}` },
            ];
            const sizeTarget =
              node.left.kind === "rcall"
                ? node.left.target
                : node.left.kind === "call"
                  ? node.left.args[0]
                  : null;
            if (
              sizeTarget &&
              sizeTarget.kind === "rcall" &&
              sizeTarget.method === "filter" &&
              sizeTarget.args[1]
            ) {
              const filterSegs = humanizeAstNode(sizeTarget.args[1]);
              if (filterSegs) {
                segments.push({ kind: "text", text: "where" }, ...filterSegs);
              }
            }
            return segments;
          }
        }

        const leftChain = extractCelMemberChain(node.left);
        const desc = leftChain ? describeFieldChain(leftChain) : null;
        if (desc && node.right.kind === "literal") {
          const val = node.right.value;
          if (desc.isStageField && typeof val === "string" && (node.op === "==" || node.op === "!=")) {
            return [
              { kind: "text", text: node.op === "!=" ? "stage is not" : "stage" },
              {
                kind: "stage",
                label: humanizeStageValue(val),
                tone: inferStageTone(val),
              },
            ];
          }
          if (typeof val === "string") {
            return [
              { kind: "field", label: desc.fieldName },
              { kind: "text", text: humanizeComparisonOp(node.op) },
              {
                kind: "stage",
                label: humanizeStageValue(val),
                tone: inferStageTone(val),
              },
            ];
          }
          return [
            { kind: "field", label: desc.fieldName },
            { kind: "text", text: humanizeComparisonOp(node.op) },
            { kind: "emphasis", text: val === null ? "empty" : String(val) },
          ];
        }
      }
      return null;
    }

    case "call": {
      if (node.fn === "has" && node.args[0]) {
        const chain = extractCelMemberChain(node.args[0]);
        const desc = chain ? describeFieldChain(chain) : null;
        if (desc) {
          return [
            { kind: "field", label: desc.fieldName },
            { kind: "text", text: "is set" },
          ];
        }
      }
      if ((node.fn === "nonEmpty" || node.fn === "isEmpty") && node.args[0]) {
        const chain = extractCelMemberChain(node.args[0]);
        const desc = chain ? describeFieldChain(chain) : null;
        if (desc) {
          return [
            { kind: "field", label: desc.fieldName },
            { kind: "text", text: node.fn === "nonEmpty" ? "is filled in" : "is empty" },
          ];
        }
      }
      return null;
    }

    case "rcall": {
      if ((node.method === "nonEmpty" || node.method === "isEmpty") && node.args.length === 0) {
        const chain = extractCelMemberChain(node.target);
        const desc = chain ? describeFieldChain(chain) : null;
        if (desc) {
          return [
            { kind: "field", label: desc.fieldName },
            { kind: "text", text: node.method === "nonEmpty" ? "is filled in" : "is empty" },
          ];
        }
      }
      if (
        (node.method === "all" || node.method === "exists" || node.method === "exists_one") &&
        node.args[1]
      ) {
        const inner = humanizeAstNode(node.args[1]);
        if (!inner) return null;
        const quantifier =
          node.method === "all"
            ? "Every item has"
            : node.method === "exists_one"
              ? "Exactly one item has"
              : "At least one item has";
        return [{ kind: "emphasis", text: quantifier }, ...inner];
      }
      if ((node.method === "contains" || node.method === "startsWith" || node.method === "endsWith") && node.args[0]?.kind === "literal") {
        const chain = extractCelMemberChain(node.target);
        const desc = chain ? describeFieldChain(chain) : null;
        if (desc) {
          const verb =
            node.method === "contains"
              ? "contains"
              : node.method === "startsWith"
                ? "starts with"
                : "ends with";
          return [
            { kind: "field", label: desc.fieldName },
            { kind: "text", text: verb },
            { kind: "emphasis", text: String(node.args[0].value) },
          ];
        }
      }
      return null;
    }

    default:
      return null;
  }
}

/**
 * Extracts complete readable conditions from a CEL expression AST without ever
 * leaking raw `r.props.` syntax or silently omitting `&&` / `||` / `!` clauses.
 */
export function humanizeCelFragment(cel: string): CoordinationRuleSegment[] {
  const trimmed = cel.trim();
  if (trimmed === "true") {
    return [{ kind: "text", text: "Every record in this database" }];
  }
  try {
    const ast = parseCelAst(trimmed);
    const rendered = humanizeAstNode(ast);
    if (rendered && rendered.length > 0) {
      return rendered;
    }
  } catch {
    // Fall through to safe summary below
  }
  return [{ kind: "text", text: "Complex condition (all configured checks must pass)" }];
}

function describePredicateConditionLines(
  predicate: CoordinationPredicate,
  databaseLabel: string,
  databasePath?: string | null,
): CoordinationRuleSegment[][] {
  switch (predicate.kind) {
    case "record":
      return [
        [
          {
            kind: "record",
            label: predicate.recordId === "self" ? databaseLabel : "Linked record",
            path: databasePath ?? undefined,
          },
          { kind: "text", text: "reaches" },
          ...humanizeCelFragment(predicate.cel),
        ],
      ];
    case "collection": {
      const lines: CoordinationRuleSegment[][] = [];
      if (predicate.requireScopeFinalized) {
        const relLabel =
          predicate.source.kind === "relation"
            ? prettifyKeyLabel(predicate.source.columnKey)
            : "Collection";
        lines.push([
          { kind: "text", text: "Relation" },
          { kind: "relation", label: relLabel },
          { kind: "text", text: "scope is" },
          { kind: "emphasis", text: "Locked" },
        ]);
      }
      if (predicate.source.kind === "relation") {
        lines.push([
          { kind: "text", text: "Linked" },
          { kind: "relation", label: prettifyKeyLabel(predicate.source.columnKey) },
          { kind: "text", text: "satisfy:" },
          ...humanizeCelFragment(predicate.cel),
        ]);
      } else {
        lines.push([
          { kind: "text", text: "Matching database records satisfy:" },
          ...humanizeCelFragment(predicate.cel),
        ]);
      }
      return lines;
    }
    case "task":
      return [[{ kind: "text", text: "Linked prerequisite task reaches" }, { kind: "stage", label: "Done", tone: "done" }]];
    case "requirement":
      return [[{ kind: "text", text: "Upstream milestone requirement is satisfied" }]];
    case "time": {
      if (predicate.afterRequirement) {
        const hours = Math.round(predicate.afterRequirement.delaySeconds / 3600);
        const label =
          hours >= 24 && hours % 24 === 0
            ? `${hours / 24} ${hours / 24 === 1 ? "day" : "days"}`
            : hours >= 1
              ? `${hours} ${hours === 1 ? "hour" : "hours"}`
              : `${predicate.afterRequirement.delaySeconds} seconds`;
        return [
          [
            { kind: "text", text: "Opens" },
            { kind: "emphasis", text: `${label} after` },
            { kind: "text", text: "upstream milestone completes" },
          ],
        ];
      }
      return [
        [
          { kind: "text", text: "Opens on" },
          { kind: "emphasis", text: predicate.notBefore ?? "scheduled date" },
        ],
      ];
    }
    case "all":
      return predicate.predicates.flatMap((child) =>
        describePredicateConditionLines(child, databaseLabel, databasePath),
      );
    case "any":
      return [
        [
          { kind: "text", text: "Any of the configured readiness conditions holds" },
        ],
      ];
    case "not":
      return [[{ kind: "text", text: "Exclusion condition holds" }]];
  }
}

function buildInvalidateLine(inv: RequirementInvalidateOnChange): CoordinationRuleSegment[] | undefined {
  const watchedFields: CoordinationRuleSegment[] = [];
  if (inv.body) {
    watchedFields.push({ kind: "field", label: "Markdown page" });
  }
  for (const col of inv.columns ?? []) {
    if (watchedFields.length > 0) watchedFields.push({ kind: "text", text: "or" });
    watchedFields.push({ kind: "field", label: col });
  }
  if (watchedFields.length === 0) return undefined;
  return [
    { kind: "text", text: "Marks approval" },
    { kind: "stage", label: "Stale", tone: "blocked" },
    { kind: "text", text: "whenever" },
    ...watchedFields,
    { kind: "text", text: "changes after sign-off" },
  ];
}

export function segmentsToPlainText(segments: readonly CoordinationRuleSegment[]): string {
  return segments
    .map((seg) => {
      if (seg.kind === "text" || seg.kind === "emphasis") return seg.text;
      return seg.label;
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export function humanizeRequirementRule(params: {
  kind: RequirementKind;
  strength: "required" | "expected" | "optional";
  databaseName?: string | null;
  databaseSingularName?: string | null;
  databasePath?: string | null;
  blocksWhenCel?: string | null;
  predicate: CoordinationPredicate | null;
  reviewConfig: RequirementReviewConfig | null;
  reviewerLabel?: string | null;
}): { humanRuleSummary: string; structuredRule: StructuredHumanRule } {
  const recordNoun =
    params.databaseSingularName?.trim() ||
    params.databaseName?.trim() ||
    "Record";

  let gateLine: CoordinationRuleSegment[];
  if (params.blocksWhenCel) {
    const verb = params.strength === "required" ? "Blocks" : "Expected before";
    gateLine = [
      { kind: "text", text: verb },
      { kind: "record", label: recordNoun, path: params.databasePath ?? undefined },
      { kind: "text", text: "entering" },
      ...humanizeCelFragment(params.blocksWhenCel),
    ];
  } else {
    gateLine = [
      { kind: "text", text: params.strength === "required" ? "Required on" : "Tracked on" },
      { kind: "record", label: recordNoun, path: params.databasePath ?? undefined },
    ];
  }

  const conditionLines: CoordinationRuleSegment[][] = [];
  if (params.kind === "quality" && params.reviewConfig) {
    const who =
      params.reviewerLabel?.trim() ||
      (params.reviewConfig.reviewerKind === "human" ? "Human reviewer" : "Assigned reviewer agent");
    const targetField = params.reviewConfig.invalidateOnChange.body
      ? "Markdown page"
      : params.reviewConfig.invalidateOnChange.columns?.[0] ?? "record";
    conditionLines.push([
      { kind: "emphasis", text: who },
      { kind: "text", text: "approves the current" },
      { kind: "field", label: targetField },
    ]);
  }

  if (params.predicate) {
    conditionLines.push(
      ...describePredicateConditionLines(params.predicate, recordNoun, params.databasePath),
    );
  }

  if (params.strength === "expected") {
    conditionLines.push([
      { kind: "text", text: "Or marked" },
      { kind: "stage", label: "Not applicable", tone: "neutral" },
      { kind: "text", text: "with a recorded reason" },
    ]);
  }

  const recheckLine =
    params.kind === "quality" && params.reviewConfig
      ? buildInvalidateLine(params.reviewConfig.invalidateOnChange)
      : undefined;

  const summaryParts = [
    segmentsToPlainText(gateLine),
    ...(conditionLines[0] ? [`until ${segmentsToPlainText(conditionLines[0])}`] : []),
  ];

  return {
    humanRuleSummary: `${summaryParts.join(" ")}.`,
    structuredRule: {
      gateLine,
      conditionLines,
      ...(recheckLine ? { recheckLine } : {}),
    },
  };
}

export function humanizeRoutineEventTrigger(params: {
  kind: RoutineEventTriggerKind;
  databaseName: string;
  databasePath: string;
  eventTypes: readonly string[];
  enteredCel?: string | null;
  batchWindowSeconds: number;
  requirementTitle?: string | null;
}): { humanSummary: string; whenThisRunsSegments: CoordinationRuleSegment[] } {
  const segments: CoordinationRuleSegment[] = [];

  if (params.kind === "review_event") {
    const phase = params.eventTypes[0] ?? "approved";
    segments.push(
      { kind: "text", text: "Runs when" },
      { kind: "emphasis", text: params.requirementTitle ?? "review" },
      { kind: "text", text: "on" },
      { kind: "record", label: params.databaseName, path: params.databasePath },
      { kind: "text", text: "moves to" },
      { kind: "stage", label: humanizeStageValue(phase), tone: inferStageTone(phase) },
    );
  } else if (params.enteredCel) {
    segments.push(
      { kind: "text", text: "Runs when a record in" },
      { kind: "record", label: params.databaseName, path: params.databasePath },
      { kind: "text", text: "enters" },
      ...humanizeCelFragment(params.enteredCel),
    );
  } else {
    const actions = params.eventTypes.length > 0 ? params.eventTypes.join(" / ") : "updated";
    segments.push(
      { kind: "text", text: "Runs when records in" },
      { kind: "record", label: params.databaseName, path: params.databasePath },
      { kind: "text", text: `are ${actions}` },
    );
  }

  if (params.batchWindowSeconds > 0) {
    segments.push(
      { kind: "text", text: "· batches bursts for" },
      { kind: "emphasis", text: `${params.batchWindowSeconds}s` },
    );
  }

  return {
    humanSummary: segmentsToPlainText(segments),
    whenThisRunsSegments: segments,
  };
}
