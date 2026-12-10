import { notifyIssueReviewState } from "../../issue-review-state-notifications.js";
import type { ActorInfo } from "../types.js";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueThreadInteractions, toolOauthStates } from "@paperclipai/db";
import { connectionIntentPayloadSchema } from "@paperclipai/shared";
import { badRequest, forbidden } from "../../../errors.js";

import { actorBinding } from "../actor.js";

const RELAY_CODE_VERIFIER_PREFIX = "paperclip-cloud-oauth-relay:";
const NON_DIRECT_CODE_VERIFIERS = new Set(["vercel-connect", "paperclip-cloud-connector"]);

export type DecodedOAuthStateCodeVerifier =
  | { mode: "direct"; codeVerifier: string }
  | { mode: "cloud_relay"; codeVerifier: string; redirectUri: string }
  | { mode: "non_direct" };

export function encodeRelayedOAuthCodeVerifier(input: {
  codeVerifier: string;
  redirectUri: string;
}): string {
  return `${RELAY_CODE_VERIFIER_PREFIX}${JSON.stringify({
    v: 1,
    codeVerifier: input.codeVerifier,
    redirectUri: input.redirectUri,
  })}`;
}

export function decodeOAuthStateCodeVerifier(raw: string): DecodedOAuthStateCodeVerifier {
  if (NON_DIRECT_CODE_VERIFIERS.has(raw)) {
    return { mode: "non_direct" };
  }
  if (!raw.startsWith(RELAY_CODE_VERIFIER_PREFIX)) {
    return { mode: "direct", codeVerifier: raw };
  }
  try {
    const parsed = JSON.parse(raw.slice(RELAY_CODE_VERIFIER_PREFIX.length)) as unknown;
    if (
      parsed
      && typeof parsed === "object"
      && !Array.isArray(parsed)
      && (parsed as Record<string, unknown>).v === 1
      && typeof (parsed as Record<string, unknown>).codeVerifier === "string"
      && ((parsed as Record<string, unknown>).codeVerifier as string).length > 0
      && typeof (parsed as Record<string, unknown>).redirectUri === "string"
      && ((parsed as Record<string, unknown>).redirectUri as string).length > 0
    ) {
      return {
        mode: "cloud_relay",
        codeVerifier: (parsed as Record<string, unknown>).codeVerifier as string,
        redirectUri: (parsed as Record<string, unknown>).redirectUri as string,
      };
    }
  } catch {
    // Fall through to non_direct so corrupt relay markers fail closed.
  }
  return { mode: "non_direct" };
}

function oauthActorType(value: string | null): ActorInfo["actorType"] | null {
  return value === "agent" ||
    value === "user" ||
    value === "system" ||
    value === "plugin"
    ? value
    : null;
}

function assertSameOAuthActor(
  stateRow: typeof toolOauthStates.$inferSelect,
  actor: ActorInfo | undefined,
) {
  const expected = {
    actorType: oauthActorType(stateRow.createdByActorType),
    actorId: stateRow.createdByActorId,
    sessionId: stateRow.createdBySessionId,
  };
  const actual = actorBinding(actor);
  if (!expected.actorType || !expected.actorId) {
    throw forbidden(
      "OAuth sign-in state is not bound to an authenticated board session",
      { code: "oauth_session_mismatch" },
    );
  }
  if (
    expected.actorType !== actual.actorType ||
    expected.actorId !== actual.actorId
  ) {
    throw forbidden(
      "OAuth sign-in must be completed by the user who started it",
      { code: "oauth_session_mismatch" },
    );
  }
  if (expected.sessionId && expected.sessionId !== actual.sessionId) {
    throw forbidden(
      "OAuth sign-in must be completed from the same authenticated session",
      { code: "oauth_session_mismatch" },
    );
  }
}

export function createOAuthStateStore(db: Db) {
  async function peekOAuthState(state: string) {
    const [row] = await db
      .select({
        companyId: toolOauthStates.companyId,
        connectionId: toolOauthStates.connectionId,
        subjectUserId: toolOauthStates.subjectUserId,
        subjectAgentId: toolOauthStates.subjectAgentId,
        returnTo: toolOauthStates.returnTo,
        issueId: toolOauthStates.issueId,
        interactionId: toolOauthStates.interactionId,
      })
      .from(toolOauthStates)
      .where(eq(toolOauthStates.state, state))
      .limit(1);
    return row ?? null;
  }

  /** Bind a callback to its initiating actor without consuming retryable state. */
async function validateOAuthState(
    state: string,
    actor: ActorInfo | undefined,
  ) {
    const [stateRow] = await db
      .select()
      .from(toolOauthStates)
      .where(eq(toolOauthStates.state, state))
      .limit(1);
    if (!stateRow)
      throw badRequest("OAuth state was not found or has already been used", { code: "oauth_state_missing" });
    if (stateRow.expiresAt.getTime() <= Date.now())
      throw badRequest("OAuth state has expired", { code: "oauth_state_expired" });
    if (stateRow.subjectUserId) {
      if (
        actor?.actorType !== "user" ||
        actor.actorId !== stateRow.subjectUserId
      ) {
        throw forbidden(
          "OAuth callback user does not match the requested subject",
      { code: "oauth_session_mismatch" },
        );
      }
    } else {
      assertSameOAuthActor(stateRow, actor);
    }
    return stateRow;
  }

  /**
   * Answer a terminal authorization callback exactly once. Actor validation
   * happens before the atomic delete, so an unbound callback cannot consume a
   * valid flow and concurrent callbacks cannot both complete it.
   */
async function consumeOAuthState(
    state: string,
    actor: ActorInfo | undefined,
  ) {
    const stateRow = await validateOAuthState(state, actor);
    const [consumed] = await db
      .delete(toolOauthStates)
      .where(eq(toolOauthStates.state, state))
      .returning();
    if (!consumed)
      throw badRequest("OAuth state was not found or has already been used", { code: "oauth_state_missing" });
    return consumed;
  }

  /**
   * End the board's "Connect your account" prompt when the user declines in the
   * provider's window (PAP-17109). Without this the card stays `pending`, so the
   * board keeps offering an authorization link for a flow the user just refused
   * and the requesting agent never learns the answer.
   *
   * Scoped to a still-`pending` row: a board user who already answered the card
   * directly keeps their own answer.
   */
async function rejectPendingOAuthInteraction(
    stateRow: typeof toolOauthStates.$inferSelect,
    actor: ActorInfo | undefined,
  ) {
    const interactionId = stateRow.interactionId;
    if (!interactionId) return;
    const now = new Date();
    const linked = await db
      .select({
        kind: issueThreadInteractions.kind,
        issueId: issueThreadInteractions.issueId,
        payload: issueThreadInteractions.payload,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.companyId, stateRow.companyId),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (linked?.kind === "connection_intent") {
      const connectionIntentPayload = connectionIntentPayloadSchema.parse(
        linked.payload,
      );
      await db
        .update(issueThreadInteractions)
        .set({
          payload: { ...connectionIntentPayload, phase: "needs_retry" },
          updatedAt: now,
        })
        .where(
          and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, stateRow.companyId),
            eq(issueThreadInteractions.status, "pending"),
          ),
        );
      return;
    }
    if (!linked) return;
    await db.transaction(async tx => {
      await notifyIssueReviewState(tx, { companyId: stateRow.companyId, issueId: linked.issueId });
      await tx
        .update(issueThreadInteractions)
        .set({
          status: "rejected",
          result: {
            version: 1,
            outcome: "rejected",


            reason:
              "Authorization was declined or cancelled in the provider's window",
          },
          resolvedByUserId: actor?.actorType === "user" ? actor.actorId : null,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, stateRow.companyId),
            eq(issueThreadInteractions.status, "pending"),
          ),
        );
    });
  }
  return { peekOAuthState, validateOAuthState, consumeOAuthState, rejectPendingOAuthInteraction };
}
export type OAuthStateStore = ReturnType<typeof createOAuthStateStore>;
