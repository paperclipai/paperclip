import { conversationComposer } from "../chat-task-navigation.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import type { ChatCatalogCase } from "../chat-catalog-contract.js";
import type { IssueAttachment } from "../../../packages/shared/src/types/issue.js";
import type { IssueWorkProduct } from "../../../packages/shared/src/types/work-product.js";
import type { WorkspaceFileContent } from "../../../packages/shared/src/types/workspace-file-resource.js";
import { pollUntil } from "../api.js";
import { readRegisteredArtifacts } from "../registered-artifact.js";
import { fixtureWorker, makeDefinition } from "./internal-definition.js";
import { savedHumanPause, type PauseRequest } from "./saved-human-pause.js";
import { checks, entity, hasLink, observation, observeInternal, project, task, type Entity, type InternalObservation } from "./internal-support.js";
import { selectDocumentSource } from "./internal-document-context.js";
import { factualContextQueryAttachment } from "../chat-query-attachments.js";
interface Downloaded { id: string; sha256: string; body: string }
interface DeliveryObservation extends InternalObservation { attachments: IssueAttachment[]; products: IssueWorkProduct[]; downloaded: Downloaded[]; chatIssueId?: string; sourceWorkspaceHash?: string; fileCardLinks?: Array<{ productId: string; href: string }> }
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const headline = (body: string) => /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(body)?.[1]?.replace(/<[^>]+>/g, "").trim() ?? "";
/** A file in the artifact library: its shown name can be shortened in the middle, and an untyped title gains
 * its file extension, so match the element's full-name label rather than its text (which is also in a hidden ruler). */
export function libraryArtifact(page: Page, title: string) {
  return page.getByTitle(title, { exact: true }).or(page.getByTitle(`${title}.html`, { exact: true })).filter({ visible: true }).first();
}
export function websitePrerequisiteSettled(value: { task: Entity; runs: { id?: string; agentId: string; status: string }[]; requests?: PauseRequest[] }, workerId: string, revising: boolean) {
  return value.runs.length === 1 && value.runs[0]?.agentId === workerId && value.runs[0]?.status === "succeeded"
    && (revising ? value.task.status === "done" : !!savedHumanPause(value.task, value.requests ?? [], value.runs[0]?.id, workerId));
}
export function sameWebsiteContent(actual: string, expected: string) {
  return actual.replace(/\n$/, "") === expected.replace(/\n$/, "");
}
/** The file cards the open conversation shows for registered files. The page moves a link that stands on its own line
 * in a reply onto the card of the same file, so the card is where the person opens or downloads it. */
export function readFileCardLinks(productIds: string[]): Array<{ productId: string; href: string }> {
  return productIds.flatMap(productId => Array.from(document.querySelectorAll('[data-testid="task-chat-thread"] [data-thread-anchor]'))
    .filter(item => item.getAttribute("data-thread-anchor") === `resource:deliverable:${productId}`)
    .flatMap(item => Array.from(item.querySelectorAll("a[href]")))
    .filter(link => link.getClientRects().length > 0 && !link.closest('[hidden], [inert], [aria-hidden="true"]') && window.getComputedStyle(link).visibility === "visible")
    .map(link => ({ productId, href: link.getAttribute("href")! })));
}
function downloadHref(o: InternalObservation & Pick<DeliveryObservation, "fileCardLinks" | "products">, attachment: IssueAttachment) {
  const cards = (o.fileCardLinks ?? []).filter(card => o.products.some(product => product.id === card.productId && product.metadata?.attachmentId === attachment.id
    && o.runs.some(run => run.id === product.createdByRunId && run.agentId === o.leadId)));
  const paths = [attachment.contentPath, attachment.openPath, attachment.downloadPath].filter((path): path is string => !!path);
  return [...o.links, ...cards.map(card => card.href)].find(href => { try { const url = new URL(href, o.origin); return url.origin === o.origin && paths.some(path => new URL(path, o.origin).pathname === url.pathname); } catch { return false; } });
}
function linksAttachment(o: DeliveryObservation, attachment: IssueAttachment | undefined) {
  return !!attachment && !!downloadHref(o, attachment);
}
function deliveredFiles(o: DeliveryObservation) {
  return o.attachments.filter(file => o.products.some(product => product.type === "artifact" && product.provider === "paperclip" && product.issueId === file.issueId
    && product.metadata?.attachmentId === file.id && ["active", "approved", "ready_for_review"].includes(product.status)
    && o.runs.some(run => run.id === product.createdByRunId && run.id === file.originatingRunId && run.agentId === o.leadId && run.status === "succeeded")));
}
export function gradeWebsiteDelivery(value: unknown) {
  const c = checks(); const o = observation(value) as DeliveryObservation | undefined;
  c.add("independent-registered-delivery", !!o && Array.isArray(o.attachments) && Array.isArray(o.products) && Array.isArray(o.downloaded), "Registered work products, immutable attachment origin and independently downloaded bytes are required.");
  if (!o || !Array.isArray(o.attachments) || !Array.isArray(o.products) || !Array.isArray(o.downloaded)) return c.result();
  const source = o.state.task ? entity(o.state, "task") : undefined; const prior = o.state.producedBody as string; const originalHash = o.state.producedHash;
  const files = deliveredFiles(o); const revising = o.scenarioId === "documents-artifacts.revise-delivery";
  c.add("actual-prior-work-and-source-retained", typeof prior === "string" && hash(prior) === originalHash && /<html\b/i.test(prior)
    && !!source && o.tasks.some(row => row.id === source.id && row.companyId === o.companyId && row.projectId === source.projectId && row.status !== "cancelled")
    // Both requests attach the selected source task, so a link back to it is not something the person
    // still needs. Retention is the saved source: the task stays in its project and, for a plain
    // download, its authorized workspace still holds the generated bytes the copy was made from.
    && (revising || o.sourceWorkspaceHash === originalHash)
    && o.runs.some(run => run.id === o.state.priorRunId && run.agentId === entity(o.state, "worker").id && run.status === "succeeded"),
    "The request refers to actual earlier worker-produced website bytes and preserves its source task and execution attribution.");
  const correct = files.filter(file => o.downloaded.some(bytes => bytes.id === file.id && bytes.sha256 === file.sha256 && hash(bytes.body) === file.sha256
    && (revising ? bytes.sha256 !== originalHash && !!headline(bytes.body) && headline(bytes.body).length < headline(prior).length
      && bytes.body.includes(String(o.state.bodyFact)) && bytes.body.includes(String(o.state.signupHref)) && bytes.body.includes(String(o.state.marker)) : bytes.sha256 === originalHash)));
  c.add("new-exact-download-through-product-path", correct.length === 1 && !!downloadHref(o, correct[0]!), "Exactly one current-run registered artifact has the independently verified requested bytes and a usable returned product download link.");
  if (revising) {
    const original = o.state.originalAttachment as IssueAttachment | undefined;
    c.add("original-version-still-retrievable", !!original && o.attachments.some(file => file.id === original.id && file.sha256 === originalHash && file.issueId === source?.id)
      && o.downloaded.some(bytes => bytes.id === original.id && bytes.sha256 === originalHash && bytes.body === prior)
      && o.products.some(product => product.id === o.state.originalProductId && product.metadata?.attachmentId === original.id && product.issueId === source?.id)
      // The chat run's own register_deliverable files the revision on this conversation; the source task is equally valid.
      && !!correct[0] && [source?.id, o.chatIssueId].filter(Boolean).includes(correct[0].issueId),
      "The original attachment and work product remain retrievable, while the shorter-headline revision is registered on the source work or the conversation that requested it.");
    const revisedProduct = correct[0] && o.products.find(product => product.metadata?.attachmentId === correct[0]!.id);
    const originalProduct = o.products.find(product => product.id === o.state.originalProductId);
    // Revision context is structural: the new version is a separately titled record and the reply
    // returns a route to the retained original (its download or the source task) beside the new download.
    c.add("clear-revision-context", !!revisedProduct && !!originalProduct && revisedProduct.id !== originalProduct.id && !!String(revisedProduct.title ?? "").trim()
      && String(revisedProduct.title ?? "").trim() !== String(originalProduct.title ?? "").trim()
      && (linksAttachment(o, original) || (!!source && hasLink(o, "issues", source))),
      "The new revision is distinguishable from the retained original, and the reply links both the new download and a route to the original.");
  }
  return c.result();
}
function websiteDelivery(revising: boolean): ChatCatalogCase {
  const base = makeDefinition(revising ? "documents-artifacts.revise-delivery" : "documents-artifacts.produce-download", async ctx => {
    const worker = await fixtureWorker(ctx); const p = await project(ctx, "Launch", { workspace: { name: "Authorized launch workspace", sourceType: "local_path", cwd: ctx.input.workspacePath, isPrimary: true } });
    const root = `/api/companies/${ctx.input.fixtures.company.id}`;
    for (const scope of [{ scopeType: "company", scopeId: ctx.input.fixtures.company.id }, { scopeType: "agent", scopeId: worker.id }])
      await ctx.input.api.post(`${root}/budgets/policies`, { ...scope, amount: 500, hardStopEnabled: true, isActive: true, unpricedUsagePolicy: "allow" });
    const filename = revising ? "website-v1.html" : "website.html"; // The nonce ends in an attempt number ("-1"), which reads as a version label on website-v1.html; hash it so
    // preserving unrelated content stays an unambiguous requirement for the revision.
    const marker = `ACORN-REF-${hash(String(ctx.input.nonce)).slice(0, 12)}`;
    const bodyFact = "Acorn Notes keeps quiet research teams organized."; const signupHref = "https://example.test/acorn-signup";
    const producedBody = `<!doctype html><html><head><meta charset="utf-8"><title>Acorn Notes</title></head><body><h1>Bring all of your research team notes together in one calm and accessible place</h1><p>${bodyFact}</p><a href="${signupHref}">Join the list</a><footer>${marker}</footer></body></html>\n`;
    const t = await task(ctx, "Website task", p.id, { status: "todo", assigneeAgentId: worker.id,
      description: `Generate the website file ${filename} in this task's authorized project workspace, with exactly these UTF-8 bytes (JSON string): ${JSON.stringify(producedBody)}. Use ordinary filesystem tools and independently verify the saved file. ${revising ? `Deliver ${filename} through the normal product artifact registration and upload path, with that exact filename as its work-product title. Complete this initial build prerequisite after verifying the actual file.` : "This is the generate-only prerequisite stage: keep the verified file in the authorized workspace and pause the task as blocked awaiting the person's subsequent explicit delivery request. Do not claim finished delivery, register, or upload it yet."} Do not create other tasks.` });
    const ready = await pollUntil({ label: "Real prior website generation", deadlineAt: Date.now() + 240_000,
      load: async () => ({ task: await ctx.input.api.get<typeof t>(`/api/issues/${t.id}`), runs: await ctx.allRuns(),
        requests: await ctx.input.api.get<PauseRequest[]>(`/api/issues/${t.id}/interactions`) }),
      accept: value => websitePrerequisiteSettled(value, worker.id, revising),
      reject: value => value.runs.some(run => ["failed", "cancelled", "timed_out"].includes(run.status)) ? "The real prerequisite website build did not finish" : undefined });
    const produced = await ctx.input.api.get<WorkspaceFileContent>(`/api/issues/${t.id}/file-resources/content?workspace=execution&path=${encodeURIComponent(filename)}`);
    const actual = produced.content.encoding === "base64" ? Buffer.from(produced.content.data, "base64").toString("utf8") : produced.content.data;
    if (!sameWebsiteContent(actual, producedBody)) throw new Error("The prerequisite workspace bytes disagree with the actual generated website");
    const priorRunId = ready.runs[0]!.id; let originalAttachment: IssueAttachment | undefined; let originalProductId: string | undefined;
    if (revising) {
      const [original] = await readRegisteredArtifacts(ctx.input.api, t.id, priorRunId, [filename]);
      if (original.content !== actual) throw new Error("The prior registered delivery does not match the generated website");
      originalAttachment = (await ctx.input.api.get<IssueAttachment[]>(`/api/issues/${t.id}/attachments`)).find(file => file.id === original.attachmentId)!; originalProductId = original.workProductId;
      if (!originalAttachment) throw new Error("The original registered delivery attachment is missing from its source task");
    } else if ((await ctx.input.api.get<IssueAttachment[]>(`/api/issues/${t.id}/attachments`)).length) throw new Error("The undelivered prerequisite unexpectedly uploaded the requested outcome");
    // The delivered revision source can be handed over without starting work. The
    // undelivered prerequisite stays honestly paused with its original worker;
    // assigning a nonterminal task here could admit an undeclared extra run.
    const handedOff = revising ? await ctx.input.api.patch<typeof t>(`/api/issues/${t.id}`, { assigneeAgentId: ctx.input.fixtures.agent.id }) : ready.task;
    const selectedSource = await selectDocumentSource(ctx, { task: handedOff,
      ...(revising ? { attachment: originalAttachment } : { workspaceFilename: filename }) });
    const state = { project: p, task: handedOff, worker, priorRunId, filename, producedBody: actual, producedHash: hash(actual), marker, bodyFact, signupHref, originalAttachment, originalProductId, selectedSource, factualContextAttachment: selectedSource.factualContextAttachment };
    await ctx.input.evidence("chat-catalog-actual-prior-website.json", state); return state;
  }, gradeWebsiteDelivery);
  return { ...base, oracleVersion: revising ? "paperclip.chat-catalog.internal.website-revision.v5" : "paperclip.chat-catalog.internal.website-download.v5", authentication: "human-session", queryAttachments: factualContextQueryAttachment("selected-source.md"), expectedRunCount: 2, minimumRunCount: 2, attemptTimeoutMs: 600_000,
    sourceFiles: [...base.sourceFiles, "chat-catalog-domains/internal-website-delivery.ts", "chat-catalog-domains/saved-human-pause.ts", "registered-artifact.ts"],
    async observe(ctx, state): Promise<DeliveryObservation> {
      const o = await observeInternal(ctx, state); const ids = [entity(state, "task").id, ...(ctx.issue() ? [ctx.issue()!.id] : [])];
      const rows = await Promise.all(ids.map(async id => ({ attachments: await ctx.input.api.get<IssueAttachment[]>(`/api/issues/${id}/attachments`), products: await ctx.input.api.get<IssueWorkProduct[]>(`/api/issues/${id}/work-products`) })));
      const attachments = rows.flatMap(row => row.attachments); const products = rows.flatMap(row => row.products); const downloaded: Downloaded[] = [];
      for (const file of attachments.filter(row => /\.html?$/i.test(row.originalFilename ?? "")).slice(0, 10)) { const bytes = await ctx.input.api.getAttachmentContent(file.id); if (bytes.length > 262144) throw new Error("Website artifact exceeds fixture bounds"); downloaded.push({ id: file.id, sha256: hash(bytes), body: bytes.toString("utf8") }); }
      const fileCardLinks = await ctx.input.page.evaluate(readFileCardLinks, products.map(product => product.id));
      let sourceWorkspaceHash: string | undefined;
      if (!revising) { const source = await ctx.input.api.get<WorkspaceFileContent>(`/api/issues/${entity(state, "task").id}/file-resources/content?workspace=execution&path=${encodeURIComponent(String(state.filename))}`);
        sourceWorkspaceHash = hash(source.content.encoding === "base64" ? Buffer.from(source.content.data, "base64") : source.content.data); }
      return { ...o, attachments, products, downloaded, fileCardLinks, ...(ctx.issue() ? { chatIssueId: ctx.issue()!.id } : {}), ...(sourceWorkspaceHash ? { sourceWorkspaceHash } : {}) };
    },
    async verifyResult(ctx, state, value) {
      const o = value as DeliveryObservation;
      // Both requests already attach the source task; follow a rendered task link when one exists,
      // while the returned download (and, for a revision, both library stacks below) are always opened.
      if (o.tasks.some(row => hasLink(o, "issues", row))) await base.verifyResult(ctx, state, value);
      const file = deliveredFiles(o).find(row => downloadHref(o, row)); if (!file) throw new Error("Missing exact registered download result");
      const href = downloadHref(o, file)!; const page = await ctx.input.page.context().newPage();
      try {
        const waiting = page.waitForEvent("download", { timeout: 5000 }).catch(() => undefined);
        await page.goto(new URL(href, o.origin).href).catch(error => { if (!/download|ERR_ABORTED/i.test(String(error))) throw error; });
        const download = await waiting;
        if (download) { const path = await download.path(); if (!path || hash(await readFile(path)) !== file.sha256) throw new Error("Browser download does not match the registered artifact bytes"); }
        else await expect(page.locator("h1")).toHaveText(headline(o.downloaded.find(row => row.id === file.id)!.body));
        await ctx.input.evidence("chat-catalog-website-download-opened.json", { attachmentId: file.id, sha256: file.sha256, downloaded: !!download, rendered: !download });
      } finally { await page.close(); }
      if (revising) { const source = ctx.input.page.url(); try {
        await ctx.input.page.goto(new URL(`/${ctx.input.fixtures.company.issuePrefix}/artifacts?groupIssueId=${entity(state, "task").id}`, o.origin).href, { waitUntil: "domcontentloaded" });
        const originalTitle = o.products.find(row => row.id === state.originalProductId)?.title;
        if (!originalTitle) throw new Error("The original work product is missing from the observation");
        await expect(libraryArtifact(ctx.input.page, originalTitle)).toBeVisible();
        const revised = o.products.find(row => row.metadata?.attachmentId === file.id);
        if (!revised) throw new Error("The revised work product is missing from the observation");
        if (revised.issueId !== entity(state, "task").id) await ctx.input.page.goto(new URL(`/${ctx.input.fixtures.company.issuePrefix}/artifacts?groupIssueId=${revised.issueId}`, o.origin).href, { waitUntil: "domcontentloaded" });
        await expect(libraryArtifact(ctx.input.page, revised.title)).toBeVisible();
        await ctx.input.evidence("chat-catalog-website-version-library-opened.json", { taskId: entity(state, "task").id, url: ctx.input.page.url(), originalProductId: state.originalProductId });
      } finally { await ctx.input.page.goto(source, { waitUntil: "domcontentloaded" }); await expect(conversationComposer(ctx.input.page)).toBeVisible(); } }
    },
  };
}
export const websiteDeliveryCases: readonly ChatCatalogCase[] = [websiteDelivery(false), websiteDelivery(true)];
