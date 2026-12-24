import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import {
  describeInteractionResolutionFailure,
  interactionResolutionErrorCode,
  interactionResolutionErrorMessage,
  isInteractionAudienceDenial,
} from "./interaction-resolution-error";

const addressedAudience = { shortSummary: "Only CodexCoder or a user can respond", isOpen: false };
const humanOnlyAudience = { shortSummary: "Only users can respond", isOpen: false };
const openAudience = { shortSummary: "Anyone can respond", isOpen: true };

/** Shapes an `ApiError` the way `errorHandler` serializes an `HttpError`. */
function denial(status: number, code: string, message: string) {
  return new ApiError(message, status, { error: message, code, details: { code } });
}

describe("interactionResolutionErrorCode", () => {
  it("reads the top-level code the API returns", () => {
    expect(interactionResolutionErrorCode(denial(403, "interaction_human_only", "human-only"))).toBe(
      "interaction_human_only",
    );
  });

  it("falls back to the code nested in details", () => {
    const error = new ApiError("nope", 403, { error: "nope", details: { code: "interaction_addressee_mismatch" } });
    expect(interactionResolutionErrorCode(error)).toBe("interaction_addressee_mismatch");
  });

  it("returns null for an error with no structured body", () => {
    expect(interactionResolutionErrorCode(new Error("network down"))).toBeNull();
  });
});

describe("isInteractionAudienceDenial", () => {
  it("recognizes every audience denial code the evaluator can return", () => {
    for (const code of [
      "interaction_human_only",
      "interaction_creator_excluded",
      "interaction_addressee_mismatch",
      "interaction_governed_action_denied",
      "interaction_run_attribution_required",
      "interaction_scope_denied",
      "human_review_required",
      "formal_approval_forbidden",
    ]) {
      expect(isInteractionAudienceDenial(denial(403, code, "denied"))).toBe(true);
    }
  });

  it("treats an uncoded 403 as an authorization refusal", () => {
    expect(isInteractionAudienceDenial(new ApiError("Forbidden", 403, { error: "Forbidden" }))).toBe(true);
  });

  it("does not treat a server fault or a settled card as an audience denial", () => {
    expect(isInteractionAudienceDenial(new ApiError("boom", 500, { error: "boom" }))).toBe(false);
    expect(isInteractionAudienceDenial(denial(409, "interaction_already_resolved", "already resolved"))).toBe(false);
  });
});

describe("describeInteractionResolutionFailure", () => {
  it("does not tell a person to retry a stale tool approval", () => {
    const message = "The connected account, credentials, or permissions changed. A new review is required.";
    expect(describeInteractionResolutionFailure(denial(409, "approved_tool_target_changed", message)))
      .toMatchObject({ kind: "settled", message });
  });

  it("surfaces 403 formal_approval_forbidden cleanly without inviting retry", () => {
    const failure = describeInteractionResolutionFailure(
      denial(403, "formal_approval_forbidden", "You do not have permission to approve this destructive action"),
      humanOnlyAudience,
    );
    expect(failure.kind).toBe("audience_denied");
    expect(failure.code).toBe("formal_approval_forbidden");
    expect(failure.message).toContain("You do not have permission to approve this destructive action.");
    expect(failure.message).not.toMatch(/try again/i);
  });

  it("treats 409 formal_approval_unavailable as settled without inviting retry", () => {
    const failure = describeInteractionResolutionFailure(
      denial(409, "formal_approval_unavailable", "Linked formal approval is no longer approvable"),
    );
    expect(failure.kind).toBe("settled");
    expect(failure.code).toBe("formal_approval_unavailable");
    expect(failure.message).not.toMatch(/try again/i);
  });
  it("keeps the server denial reason and names who can respond", () => {
    const failure = describeInteractionResolutionFailure(
      denial(403, "interaction_human_only", "This issue-thread interaction is human-only"),
      humanOnlyAudience,
    );

    expect(failure.kind).toBe("audience_denied");
    expect(failure.code).toBe("interaction_human_only");
    expect(failure.message).toBe(
      "This issue-thread interaction is human-only. Only users can respond.",
    );
    // A policy denial is permanent: never invite a retry that will fail again.
    expect(failure.message).not.toMatch(/try again/i);
  });

  it("names the addressed responder for an addressee mismatch", () => {
    expect(
      interactionResolutionErrorMessage(
        denial(
          403,
          "interaction_addressee_mismatch",
          "Only the addressed agent or an authorized human may resolve this issue-thread interaction",
        ),
        addressedAudience,
      ),
    ).toContain("Only CodexCoder or a user can respond.");
  });

  it("still explains a denial when no audience is known", () => {
    const failure = describeInteractionResolutionFailure(
      denial(403, "interaction_creator_excluded", "This issue-thread interaction requires a resolver other than its creator"),
      null,
    );

    expect(failure.message).toBe(
      "This issue-thread interaction requires a resolver other than its creator.",
    );
    expect(failure.message).not.toMatch(/try again/i);
  });

  // PAP-17289: the responder clause explains a denial, so it must never
  // contradict it. An open card has no narrower audience to point at.
  it("does not append the open-default clause to a refusal it would refute", () => {
    const failure = describeInteractionResolutionFailure(
      denial(
        403,
        "interaction_addressee_mismatch",
        "Only the addressed agent can resolve this interaction",
      ),
      openAudience,
    );

    expect(failure.kind).toBe("audience_denied");
    expect(failure.message).toBe("Only the addressed agent can resolve this interaction.");
    expect(failure.message).not.toMatch(/anyone can respond/i);
  });

  it("keeps the server's own text for an uncoded 403 instead of inventing a cause", () => {
    const failure = describeInteractionResolutionFailure(
      new ApiError("Forbidden", 403, { error: "Forbidden" }),
      openAudience,
    );

    expect(failure).toMatchObject({ kind: "audience_denied", code: null, message: "Forbidden." });
    expect(failure.message).not.toMatch(/resolver audience/i);
    expect(failure.message).not.toMatch(/try again/i);
  });

  it("restates the refusal without claiming an audience cause when a 403 says nothing", () => {
    const failure = describeInteractionResolutionFailure(new ApiError("", 403, null), null);

    expect(failure.message).toBe("You do not have permission to respond to this card.");
    expect(failure.message).not.toMatch(/resolver audience/i);
  });

  it("does not ask for a retry when the card has already moved on", () => {
    const failure = describeInteractionResolutionFailure(
      denial(409, "interaction_superseded", "This confirmation was superseded by a newer request"),
      humanOnlyAudience,
    );

    expect(failure.kind).toBe("settled");
    expect(failure.message).toBe("This confirmation was superseded by a newer request.");
    expect(failure.message).not.toMatch(/try again/i);
  });

  it("keeps the retry prompt for a genuinely transient failure", () => {
    expect(
      describeInteractionResolutionFailure(new ApiError("Request failed: 503", 503, null), humanOnlyAudience),
    ).toMatchObject({
      kind: "transient",
      message: "Paperclip is temporarily unavailable. Please try again in a moment.",
    });
  });

  it("never shows a raw gateway code", () => {
    const failure = describeInteractionResolutionFailure(
      new ApiError("tenant_app_unavailable", 503, { error: "tenant_app_unavailable" }),
      humanOnlyAudience,
    );
    expect(failure.kind).toBe("transient");
    expect(failure.code).toBeNull();
    expect(failure.message).not.toMatch(/tenant_app_unavailable/);
    expect(failure.message).toMatch(/try again/i);
  });

  it("does not echo a raw code for a non-transient failure", () => {
    expect(
      interactionResolutionErrorMessage(new ApiError("internal_error", 500, { error: "internal_error" }), null),
    ).toBe("Couldn't submit. Try again.");
  });

  it("falls back to generic copy when nothing explains the failure", () => {
    expect(describeInteractionResolutionFailure(undefined, null)).toMatchObject({
      kind: "transient",
      message: "Couldn't submit. Try again.",
    });
  });

  it("leaves punctuation the server already wrote alone", () => {
    expect(
      interactionResolutionErrorMessage(denial(403, "interaction_human_only", "Agents cannot resolve this."), null),
    ).toBe("Agents cannot resolve this.");
  });

  it("includes Zod validation field details for rejected interaction responses", () => {
    const body = {
      error: "Validation error",
      details: [{ path: ["answers"], message: "Too big: expected array to have <=20 items" }],
    };
    expect(interactionResolutionErrorMessage(new ApiError("Validation error", 400, body), null))
      .toBe("Validation error: answers: Too big: expected array to have <=20 items. Try again.");
  });

  it("does not leak a raw code when array details are present on a raw error", () => {
    const error = new ApiError("internal_error", 500, {
      error: "internal_error",
      details: [{ path: ["answers"], message: "Invalid input" }],
    });
    expect(interactionResolutionErrorMessage(error, null)).toBe("Couldn't submit. Try again.");
  });
});
