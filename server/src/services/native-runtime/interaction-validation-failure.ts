import type { ZodIssue } from "zod";

// Only schema-owned names may appear in diagnostics. Record keys, rejected
// values, custom messages and enum options may contain submitted secrets.
const fields = new Set([
  "kind", "idempotencyKey", "sourceRunId", "title", "summary", "continuationPolicy",
  "payload", "version", "prompt", "detailsMarkdown", "acceptLabel", "rejectLabel",
  "rejectRequiresReason", "rejectReasonLabel", "allowDeclineReason", "declineReasonPlaceholder",
  "supersedeOnUserComment", "target", "type", "issueId", "key", "revisionId",
  "questionSet", "schema", "questions", "options", "id", "label", "description",
  "answerMode", "selectionMode", "required", "allowFreeText", "placeholder",
  "items", "tasks", "reason", "toolAction", "secretProposal",
]);

export function interactionValidationFailure(issues: readonly ZodIssue[]) {
  const details = issues.slice(0, 30).map(issue => {
    const path = issue.path.slice(0, 12).map(part => typeof part === "number" && Number.isSafeInteger(part)
      ? part : typeof part === "string" && fields.has(part) ? part : "[field]");
    let message = "Invalid value.";
    if (issue.code === "too_big" || issue.code === "too_small") {
      const limit = issue.code === "too_big" ? issue.maximum : issue.minimum;
      if (typeof limit === "number" && Number.isFinite(limit)) {
        const unit = issue.origin === "string" ? " characters" : issue.origin === "array" ? " items" : "";
        const comparison = issue.code === "too_big"
          ? issue.inclusive ? "at most" : "less than"
          : issue.inclusive ? "at least" : "more than";
        message = `Must contain ${comparison} ${limit}${unit}.`;
      }
    } else if (issue.code === "invalid_type") {
      message = "Required value has the wrong type or is missing.";
    } else if (issue.code === "unrecognized_keys") {
      message = "Unexpected fields are not allowed.";
    }
    return { path, code: issue.code, message };
  });
  return {
    outcome: "failed", error: { code: "schema_validation_failed", message: "Validation error",
      retryable: false, details },
    execution: { disposition: "not_started" },
  };
}
