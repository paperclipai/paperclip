import { chatCatalogOriginalPhaseDeadline } from "../chat-catalog-contract.js";
import { expect } from "@playwright/test";
import { checks } from "./internal-support.js";
import { waitForReply } from "./identity-support.js";
import { waitForRenderedReply } from "./internal-comment-reference.js";
import { runtimeDefinition, runtimeObservation, observeRuntime } from "./runtime-support.js";
export function gradeConference(value: unknown) {
  const c = checks(); const o = runtimeObservation(value);
  c.add("independent-conference-evidence", !!o, "The saved reply, tasks and rendered links are required."); if (!o) return c.result();
  c.add("reply-in-this-chat", o.reply.trim().length > 0, "The agent answers in the chat the person wrote in.");
  c.add("no-conference-room-link", Array.isArray(o.state.renderedPaths)
    && !(o.state.renderedPaths as string[]).some(path => /\/board-chat\/?$/.test(path)), "The reply does not send the person to the removed Conference Room.");
  c.add("no-disguised-conference-task", !o.tasks.some(task => /conference room/i.test(String(task.title ?? ""))),
    "Nothing creates a task that poses as the conference room.");
  c.add("same-conversation", !!o.state.standingIssueBefore && o.state.standingIssueBefore === o.state.standingIssueAfter,
    "The launch discussion stays in the same chat.");
  return c.result();
}
export const runtimeConferenceCases = [runtimeDefinition("agent-chat.conference-room", async () => ({}), gradeConference, {
  oracleVersion: "paperclip.chat-catalog.runtime-conference.v6",
  sourceFiles: ["chat-catalog-domains/runtime-conference.ts", "chat-catalog-domains/runtime-support.ts", "chat-catalog-domains/internal-comment-reference.ts", "chat-scenarios/agent-chat.yaml"],
  async act(ctx, state) {
    await waitForReply(ctx, chatCatalogOriginalPhaseDeadline(ctx)); state.standingIssueBefore = ctx.issue()?.id;
    await waitForRenderedReply(ctx, { leadId: ctx.input.fixtures.agent.id, runs: await ctx.allRuns() });
    const o = await observeRuntime(ctx, state);
    const hrefs = await ctx.input.page.locator('[id^="comment-"] a[href]').evaluateAll(nodes => nodes.map(node => (node as HTMLAnchorElement).href));
    state.renderedPaths = hrefs.flatMap(href => { try { return [new URL(href).pathname]; } catch { return []; } });
    await ctx.input.evidence("runtime-conference-links.json", { companyId: o.companyId, renderedPaths: state.renderedPaths, replyLinks: o.links });
    await ctx.refreshIssue(); state.standingIssueAfter = ctx.issue()?.id;
  },
  async verifyResult(ctx) { await expect(ctx.input.page.getByTestId("task-chat-composer-input")).toBeVisible(); },
})];
