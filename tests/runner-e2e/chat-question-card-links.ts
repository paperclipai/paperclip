import type { Locator, Page } from "@playwright/test";
import type { ChatRun } from "./chat-flow.js";

/**
 * Links a person can click on the question card a run left as its answer. The agent may end its turn on a
 * card instead of a comment, and the conversation then shows that card in place of the composer. Only anchors
 * the page rendered count: a path the card shows as plain text is not a link.
 */
export interface QuestionCardInteraction {
  id?: string; companyId?: string; issueId?: string; kind?: string; status?: string; createdByAgentId?: string | null;
  createdByUserId?: string | null; sourceRunId?: string | null; dismissedAt?: unknown; resolvedAt?: unknown;
}
/** The conversation's pending question cards that one of the lead's own runs in it created. */
export function pendingLeadQuestionCards(input: { companyId: string; sourceId: string; leadId: string; runs: readonly ChatRun[]; interactions: readonly QuestionCardInteraction[] }): string[] {
  const runs = new Set(input.runs.filter(run => run.agentId === input.leadId && run.companyId === input.companyId
    && ((run as ChatRun & { nativeIssueId?: string }).nativeIssueId ?? run.contextSnapshot?.issueId) === input.sourceId).map(run => run.id));
  return input.interactions.filter(card => typeof card.id === "string" && card.kind === "ask_user_questions" && card.status === "pending"
    && !card.dismissedAt && !card.resolvedAt && card.companyId === input.companyId && card.issueId === input.sourceId
    && card.createdByAgentId === input.leadId && !card.createdByUserId && !!card.sourceRunId && runs.has(card.sourceRunId)).map(card => card.id!);
}
const TAKEOVER = "task-chat-composer-takeover";
/** Runs in the page. Undefined while none of the cards is shown. */
export function readQuestionCardDomLinks(input: { cardIds: string[]; takeover: string }): string[] | undefined {
  const visible = (element: Element) => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (node.hasAttribute("hidden") || node.hasAttribute("inert") || node.getAttribute("aria-hidden") === "true") return false;
      const style = window.getComputedStyle(node);
      if (style.display === "none" || ["hidden", "collapse"].includes(style.visibility) || style.opacity === "0") return false;
    }
    return element.getClientRects().length > 0;
  };
  const shown = Array.from(document.querySelectorAll(`[data-testid="${input.takeover}"]`)).filter(node => visible(node)
    && Array.from(node.querySelectorAll("[id]")).some(child => child.id.endsWith("-prompt") && input.cardIds.some(id => child.id.startsWith(`${id}-`))));
  if (!shown.length) return undefined;
  return [...new Set(shown.flatMap(node => Array.from(node.querySelectorAll("a[href]")).filter(visible).map(link => link.getAttribute("href")!)))];
}
export const QUESTION_CARD_RENDER_WAIT_MS = 10_000;
/** The API reports a saved card before the open conversation shows it, so wait (bounded) for it to appear. */
export async function collectQuestionCardLinks(page: Pick<Page, "evaluate">, cardIds: string[], timeoutMs = QUESTION_CARD_RENDER_WAIT_MS, intervalMs = 250): Promise<string[]> {
  if (!cardIds.length) return [];
  for (let attempt = 0, attempts = Math.max(1, Math.ceil(timeoutMs / intervalMs)); attempt < attempts; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, intervalMs));
    const links = await page.evaluate(readQuestionCardDomLinks, { cardIds, takeover: TAKEOVER });
    if (links) return links;
  }
  return [];
}
export function questionCardLinkLocator(page: Page, href: string): Locator {
  return page.getByTestId(TAKEOVER).locator(`a[href=${JSON.stringify(href)}]`);
}
