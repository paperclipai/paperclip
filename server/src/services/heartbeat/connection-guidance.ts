import { and, eq } from "drizzle-orm";
import { issueThreadInteractions } from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { CONNECTION_INTENT_AGENT_GUIDANCE } from "@paperclipai/shared";

// Task text that may ask for a service connection, a credential or access.
// A false match only costs prompt tokens; a missed one hides the guidance.
const CONNECTION_TEXT_PATTERN =
  /\b(?:connect(?:s|ed|ing|ions?|ors?)?|integrat\w*|oauth|credentials?|secrets?|api[ -]?keys?|tokens? for|grant access|access requests?|sign[ -]?in to)\b/i;

/**
 * Decides whether a wake prompt carries the "Connection tools:" block.
 * The block costs about 1k tokens per run and only connection
 * work uses it, so ordinary task wakes leave it out.
 */
export function wakeNeedsConnectionGuidance(input: {
  hasIssue: boolean;
  wakeInteractionKind?: string | null;
  issueHasConnectionCard: boolean;
  texts: Array<string | null | undefined>;
}): boolean {
  // A wake without a task has no text to judge, so keep the old behaviour.
  if (!input.hasIssue) return true;
  if (input.wakeInteractionKind === "connection_intent") return true;
  if (input.issueHasConnectionCard) return true;
  return input.texts.some((text) => typeof text === "string" && CONNECTION_TEXT_PATTERN.test(text));
}

export async function issueHasConnectionCard(db: Db, issueId: string): Promise<boolean> {
  const rows = await db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(and(eq(issueThreadInteractions.issueId, issueId), eq(issueThreadInteractions.kind, "connection_intent")))
    .limit(1);
  return rows.length > 0;
}

export function connectionGuidanceFor(needed: boolean): string | null {
  return needed ? CONNECTION_INTENT_AGENT_GUIDANCE : null;
}
