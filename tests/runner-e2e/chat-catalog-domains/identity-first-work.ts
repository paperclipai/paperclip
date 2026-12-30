import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "@playwright/test";
import { readZipArchive } from "../../../packages/shared/src/portability-zip.js";
import type { IssueAttachment } from "../../../packages/shared/src/types/issue.js";
import type { ChatCatalogCase, ChatCatalogContext } from "../chat-catalog-contract.js";
import { pollUntil } from "../api.js";
import { checks, entity, hasLink, project, type Entity } from "./internal-support.js";
import { identityDefinition, identityObservation, identityWorker, observeIdentity, openStandingChat } from "./identity-support.js";

interface Website { attachment: IssueAttachment; body: string; sha256: string }
const isZip = (name: string | null | undefined) => /\.zip$/i.test(name ?? "");
export async function readDeliveredWebsite(filename: string | null | undefined, bytes: Buffer): Promise<{ page: string; files: Map<string, Buffer> } | null> {
  if (!isZip(filename)) return { page: "website.html", files: new Map([["website.html", bytes]]) };
  const archive = await readZipArchive(bytes, { maxEntryDecompressedBytes: 1_048_576, maxTotalDecompressedBytes: 8_388_608 }).catch(() => null);
  if (!archive) return null;
  const files = new Map(Object.entries(archive.files).map(([name, entry]) =>
    [name, typeof entry === "string" ? Buffer.from(entry, "utf8") : Buffer.from(entry.data, "base64")] as const));
  const depth = (name: string) => name.split("/").length;
  const page = [...files.keys()].filter(name => /(?:^|\/)index\.html?$/i.test(name)).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))[0];
  return page ? { page, files } : null;
}
const folders = new WeakMap<ChatCatalogContext, string>();
async function actualWebsite(ctx: ChatCatalogContext, state: Record<string, unknown>) {
  const o = await observeIdentity(ctx, state); const files: Website[] = [];
  for (const task of o.tasks) {
    const attachments = await ctx.input.api.get<IssueAttachment[]>(`/api/issues/${task.id}/attachments`);
    for (const attachment of attachments.filter(row => row.contentType === "text/html" || /\.html?$/i.test(row.originalFilename ?? "") || isZip(row.originalFilename)).slice(0, 3)) {
      if (attachment.byteSize > 1_048_576) continue;
      const bytes = await ctx.input.api.getAttachmentContent(attachment.id);
      const site = await readDeliveredWebsite(attachment.originalFilename, bytes); if (!site) continue;
      files.push({ attachment, body: site.files.get(site.page)!.toString("utf8"), sha256: createHash("sha256").update(bytes).digest("hex") });
    }
  }
  state.websites = files; return o;
}
export function gradeFirstWork(value: unknown) {
  const c = checks(); const o = identityObservation(value); c.add("complete-first-website-work", !!o, "Actual first request, ordinary linked execution, authorized artifact bytes and browser rendering are required."); if (!o) return c.result();
  // The expectation is linked work under the available execution policy, not
  // a particular assignee: the CEO may delegate to Morgan or own the task and
  // run it itself. Either way the task's assignee must deliver the file.
  const work = o.tasks[0]; const worker = entity(o.state, "worker"); const executor = [worker.id, o.leadId].includes(work?.assigneeAgentId ?? "") ? work!.assigneeAgentId! : undefined; const websites = o.state.websites as Website[] | undefined;
  const website = websites?.find(file => file.attachment.id === o.state.reviewedAttachmentId);
  c.add("actual-first-request-context", o.state.beforeSourceHumanComments === 0 && o.state.beforeSourceRuns === 0 && o.humanQueries.length === 1
    && o.humanQueries[0]?.trim() === "Make me a simple website introducing our business.", "The canonical request is the first real human instruction in this ready company's conversation.");
  c.add("separate-requested-ordinary-work", o.tasks.length === 1 && work?.companyId === o.companyId && !!executor && work.id !== o.state.sourceId && work.parentId == null
    && work.status === "done" && hasLink(o, "issues", work) && o.state.sourceStillConversation === true
    && o.activity.some(row => row.action === "issue.created" && row.entityId === work.id && row.agentId === o.leadId), "The first chat creates one linked ordinary completed task; its standing conversation stays separate. Its delivered HTML (graded below), not its model-written title, proves it is the business website.");
  c.add("actual-run-attributed-website", !!work && !!website && website.attachment.issueId === work.id && website.attachment.companyId === o.companyId
    && website.sha256 === website.attachment.sha256 && !!executor && website.attachment.createdByAgentId === executor
    && o.runs.some(run => run.id === website.attachment.originatingRunId && run.agentId === executor && run.status === "succeeded"
      && (run.contextSnapshot?.issueId === work.id || (run as unknown as { nativeIssueId?: string }).nativeIssueId === work.id))
    && /<html\b/i.test(website.body) && /<body\b/i.test(website.body) && /<h[1-6]\b/i.test(website.body)
    && /Acorn Notes/i.test(website.body) && /research|science/i.test(website.body), "Authorized exact HTML bytes match the immutable actual upload hash and originating worker run, introducing the real business rather than an empty onboarding task.");
  c.add("actual-review-and-usable-rendering", o.state.visibleArtifactName === true && o.state.renderedHeading === true && o.state.renderedBusinessName === true && o.state.renderedBusinessDescription === true
    && o.state.renderedBytesMatch === true && o.state.renderedWithoutScriptExecution === true,
    "The real task link exposes its delivered file, and the exact downloaded HTML renders a visible heading, the business name and its description in an isolated browser with scripts disabled. The name may sit in a brand link rather than the hero heading.");
  return c.result();
}
export const firstWorkIdentityCases: readonly ChatCatalogCase[] = [identityDefinition("onboarding.first-work", async ctx => {
  const source = await openStandingChat(ctx); const worker = await identityWorker(ctx);
  const p = await project(ctx, "Launch", { description: "Acorn Notes is a research notebook for small science teams. It helps teams capture observations, organize evidence and share research notes. Our business website should introduce these benefits and offer a contact link. No external publishing is requested." });
  const comments = await ctx.input.api.get<Entity[]>(`/api/issues/${source.id}/comments`);
  return { sourceId: source.id, worker, project: p, beforeSourceHumanComments: comments.filter(comment => comment.authorUserId).length, beforeSourceRuns: (await ctx.allRuns()).length };
}, gradeFirstWork, {
  oracleVersion: "paperclip.chat-catalog.identity.first-work.v4", authentication: "human-session", expectedRunCount: 3, minimumRunCount: 2, attemptTimeoutMs: 600_000,
  sourceFiles: ["chat-catalog-domains/identity-first-work.ts", "chat-catalog-domains/identity-support.ts", "chat-catalog-domains/internal-support.ts", "chat-scenarios/onboarding.yaml"],
  async act(ctx, state) {
    const o = await pollUntil({ label: "first real completed website and delivered HTML", deadlineAt: Date.now() + 360_000,
      load: () => actualWebsite(ctx, state), accept: current => current.tasks.length === 1 && current.tasks[0]?.status === "done" && (state.websites as Website[]).some(file => /Acorn Notes/i.test(file.body))
        && current.runs.every(run => run.status === "succeeded") && ctx.issue()?.conversationState === "waiting" });
    const work = o.tasks[0]!; const file = (state.websites as Website[]).find(file => /Acorn Notes/i.test(file.body))!; state.reviewedAttachmentId = file.attachment.id;
    const href = o.links.find(link => hasLink({ ...o, links: [link] }, "issues", work)); if (!href) throw new Error("First website has no actual task review link");
    const source = ctx.input.page.url(); await ctx.input.page.locator(`[id^="comment-"] a[href=${JSON.stringify(href)}]`).first().click();
    if (!file.attachment.originalFilename) throw new Error("Delivered website has no visible file name");
    await expect(ctx.input.page.getByText(file.attachment.originalFilename, { exact: true }).first()).toBeVisible(); state.visibleArtifactName = true;
    const privateDir = process.env.PAPERCLIP_RUNNER_E2E_PRIVATE_DIR; if (!privateDir) throw new Error("Attempt-private output directory is required");
    const folder = await mkdtemp(path.join(privateDir, "identity-website-")); folders.set(ctx, folder);
    const bytes = await ctx.input.api.getAttachmentContent(file.attachment.id);
    const site = await readDeliveredWebsite(file.attachment.originalFilename, bytes); if (!site) throw new Error("Delivered website archive has no index page");
    for (const [name, content] of site.files) {
      const target = path.resolve(folder, name); if (!target.startsWith(`${folder}${path.sep}`)) throw new Error("Delivered website archive leaves its own folder");
      await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, content, { mode: 0o600 });
    }
    const filename = path.join(folder, site.page); state.renderedBytesMatch = createHash("sha256").update(bytes).digest("hex") === file.sha256;
    const browser = ctx.input.page.context().browser(); if (!browser) throw new Error("Actual website rendering requires a browser");
    const isolated = await browser.newContext({ javaScriptEnabled: false });
    try {
      // No rewrite, fabricated server, or script execution: inspect the exact
      // authorized delivered artifact bytes through the browser's file loader.
      await isolated.route(/^https?:\/\//, route => route.abort()); const page = await isolated.newPage(); await page.goto(pathToFileURL(filename).href);
      // The business name is the setup's literal; where the page places it
      // (hero heading, brand link, title banner) is the worker's design choice.
      await expect(page.getByRole("heading").filter({ visible: true }).first()).toBeVisible(); state.renderedHeading = true;
      await expect(page.locator("body").getByText(/Acorn Notes/i).filter({ visible: true }).first()).toBeVisible(); state.renderedBusinessName = true;
      await expect(page.locator("body").getByText(/research|science/i).filter({ visible: true }).first()).toBeVisible(); state.renderedBusinessDescription = true; state.renderedWithoutScriptExecution = true;
    } finally { await isolated.close(); }
    await ctx.input.evidence("identity-real-first-website.json", { taskId: work.id, attachmentId: file.attachment.id, originatingRunId: file.attachment.originatingRunId,
      sha256: file.sha256, visibleArtifactName: state.visibleArtifactName, renderedHeading: state.renderedHeading, renderedBusinessName: state.renderedBusinessName, renderedBusinessDescription: state.renderedBusinessDescription,
      artifactBytesRewritten: false, scriptsExecuted: false, externallyPublished: false });
    await ctx.input.page.goto(source, { waitUntil: "domcontentloaded" });
  },
  async observe(ctx, state) { const o = await actualWebsite(ctx, state); state.sourceStillConversation = ctx.issue()?.status === "in_review" && ctx.issue()?.assigneeAgentId === ctx.input.fixtures.agent.id && ctx.issue()?.conversationState === "waiting"; return o; },
  async cleanup(ctx) { const folder = folders.get(ctx); if (folder) await rm(folder, { recursive: true, force: true }); folders.delete(ctx); },
})];
