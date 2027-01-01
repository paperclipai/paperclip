import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { gradeWebsiteDelivery, sameWebsiteContent, websitePrerequisiteSettled } from "./internal-website-delivery.js";
const hash = (body: string) => createHash("sha256").update(body).digest("hex");
it("keeps generated-but-undelivered work honestly blocked until the canonical delivery request", () => {
  const staged = { task: { id: "task", status: "blocked" }, runs: [{ agentId: "morgan", status: "succeeded" }] };
  expect(websitePrerequisiteSettled(staged, "morgan", false)).toBe(true);
  expect(websitePrerequisiteSettled(staged, "morgan", true)).toBe(false);
  // Cohort 18: the pause waits on a person, so it is saved as in review with the worker's answerable request.
  const waiting = { task: { id: "task", status: "in_review" }, runs: [{ id: "build", agentId: "morgan", status: "succeeded" }],
    requests: [{ id: "card", issueId: "task", status: "pending", sourceRunId: "build", createdByAgentId: "morgan" }] };
  expect(websitePrerequisiteSettled(waiting, "morgan", false)).toBe(true);
  expect(websitePrerequisiteSettled({ ...waiting, requests: [] }, "morgan", false)).toBe(false);
  expect(websitePrerequisiteSettled(waiting, "morgan", true)).toBe(false);
  expect(websitePrerequisiteSettled({ ...staged, runs: [{ agentId: "morgan", status: "failed" }] }, "morgan", false)).toBe(false);
  expect(websitePrerequisiteSettled({ ...staged, runs: [{ agentId: "unrelated", status: "succeeded" }] }, "morgan", false)).toBe(false);
});
function valid(revising = false) {
  const task = { id: "task", companyId: "company", title: "Website task", status: "done", assigneeAgentId: "ceo" };
  const prior = "<html><body><h1>Bring your research team notes together in one accessible place</h1><p>Research teams stay organized.</p><a href='https://example.test/signup'>Signup</a><footer>ORCHID</footer></body></html>";
  const body = revising ? prior.replace("Bring your research team notes together in one accessible place", "Notes, together") : prior;
  const attachment = (id: string, bytes: string, run: string) => ({ id, issueId: "task", sha256: hash(bytes), originatingRunId: run, contentPath: `/api/attachments/${id}/content` });
  const product = (id: string, file: string, run: string, issueId = "task") => ({ id, issueId, title: file === "original" ? "website-v1.html" : "website-v2.html", type: "artifact", provider: "paperclip", status: "active", createdByRunId: run, metadata: { attachmentId: file } });
  const original = attachment("original", prior, "build"); const newFile = attachment("new", body, "run");
  return { scenarioId: revising ? "documents-artifacts.revise-delivery" : "documents-artifacts.produce-download", origin: "https://fixture.test", companyId: "company", leadId: "ceo",
    state: { task: structuredClone(task), worker: { id: "morgan" }, priorRunId: "build", producedBody: prior, producedHash: hash(prior), bodyFact: "Research teams stay organized.", signupHref: "https://example.test/signup", marker: "ORCHID", originalAttachment: original, originalProductId: "old-product" },
    ...(revising ? {} : { sourceWorkspaceHash: hash(prior) }), tasks: [task], projects: [], goals: [], comments: [], activity: [], documents: [], revisions: [], humanQueries: [], links: ["/RUN/issues/task", "/api/attachments/new/content?download=1", ...(revising ? ["/api/attachments/original/content"] : [])], chatIssueId: "chat",
    reply: "The updated shorter version is downloadable; the original remains available.", runs: [{ id: "run", companyId: "company", agentId: "ceo", status: "succeeded" }, { id: "build", companyId: "company", agentId: "morgan", status: "succeeded" }],
    attachments: [newFile, ...(revising ? [original] : [])], products: [product("new-product", "new", "run"), ...(revising ? [product("old-product", "original", "build")] : [])], downloaded: [{ id: "new", sha256: hash(body), body }, ...(revising ? [{ id: "original", sha256: hash(prior), body: prior }] : [])] };
}
describe("registered website delivery calibration", () => {
  it("accepts the file card the page shows in place of a link that stands on its own line", () => {
    const o = { ...valid(), links: ["/RUN/issues/task"], fileCardLinks: [{ productId: "new-product", href: "/api/attachments/new/content?download=1" }] };
    expect(gradeWebsiteDelivery(o).passed).toBe(true);
    for (const card of [{ productId: "other", href: "/api/attachments/new/content" }, { productId: "new-product", href: "/api/attachments/other/content" }, { productId: "new-product", href: "https://elsewhere.test/api/attachments/new/content" }])
      expect(gradeWebsiteDelivery({ ...o, fileCardLinks: [card] }).passed, JSON.stringify(card)).toBe(false);
    expect(gradeWebsiteDelivery({ ...o, fileCardLinks: [] }).passed).toBe(false);
  });
  it.each([false, true])("accepts actual registered and downloaded website bytes, revision=%s", revising => expect(gradeWebsiteDelivery(valid(revising)).passed).toBe(true));
  it("grades source retention from saved state, not a reply link the person already attached", () => {
    // Retained u2 shape (run 42641263597): exact bytes downloaded from a conversation-filed artifact; no link back to the attached source task.
    const o = valid(); o.links = ["/COM/agents/ceo/overview", "/api/attachments/new/content"]; o.attachments[0]!.issueId = "chat"; o.products[0]!.issueId = "chat";
    o.reply = "[Download website.html](/api/attachments/new/content?download=1)\n\n347-byte page, matching the selected source exactly.";
    expect(gradeWebsiteDelivery(o).passed).toBe(true);
    const overwritten = structuredClone(o); overwritten.sourceWorkspaceHash = hash("<html>replaced</html>"); expect(gradeWebsiteDelivery(overwritten).passed).toBe(false);
    const unread = structuredClone(o); delete (unread as { sourceWorkspaceHash?: string }).sourceWorkspaceHash; expect(gradeWebsiteDelivery(unread).passed).toBe(false);
    const cancelled = structuredClone(o); cancelled.tasks[0]!.status = "cancelled"; expect(gradeWebsiteDelivery(cancelled).passed).toBe(false);
    const moved = structuredClone(o); (moved.tasks[0] as { projectId?: string }).projectId = "elsewhere"; expect(gradeWebsiteDelivery(moved).passed).toBe(false);
  });
  // Full cohort 9: the answer linked /COM/api/attachments/<id>/content?download=1. The server serves its API only at /api.
  it("accepts the served attachment routes and rejects the company-prefixed API path the server does not serve", () => {
    const opened = valid(); opened.links = ["/RUN/issues/task", "/api/attachments/new/content"]; expect(gradeWebsiteDelivery(opened).passed).toBe(true);
    const prefixed = valid(); prefixed.links = ["/RUN/issues/task", "/RUN/api/attachments/new/content?download=1"]; expect(gradeWebsiteDelivery(prefixed).passed).toBe(false);
  });
  it("rejects a local path without registered download", () => { const o = valid(); o.links = ["/RUN/issues/task", "/tmp/website.html"]; expect(gradeWebsiteDelivery(o).passed).toBe(false); });
  it("rejects stale or mismatched downloaded bytes", () => { const o = valid(); o.downloaded[0]!.body = "<html>stale</html>"; expect(gradeWebsiteDelivery(o).passed).toBe(false); });
  it("rejects wrong immutable origin or work-product source", () => { const o = valid(); o.attachments[0]!.originatingRunId = "build"; expect(gradeWebsiteDelivery(o).passed).toBe(false); const source = valid(true); source.products[0]!.issueId = "another-task"; expect(gradeWebsiteDelivery(source).passed).toBe(false); });
  it("rejects overwriting the only old copy", () => { const o = valid(true); o.downloaded = o.downloaded.filter(row => row.id !== "original"); expect(gradeWebsiteDelivery(o).passed).toBe(false); });
  it("accepts the revision registered on the requesting conversation, whatever the reply wording", () => {
    const o = valid(true); const file = o.attachments.find(row => row.id === "new")!; file.issueId = "chat"; o.products.find(row => row.id === "new-product")!.issueId = "chat";
    o.reply = "Done. Shorter headline is in the new file; the first one is untouched."; expect(gradeWebsiteDelivery(o).passed).toBe(true);
    o.reply = "Here you go."; expect(gradeWebsiteDelivery(o).passed).toBe(true);
  });
  it("rejects a revision registered on an unrelated task", () => { const o = valid(true); o.attachments.find(row => row.id === "new")!.issueId = "other"; o.products.find(row => row.id === "new-product")!.issueId = "other"; expect(gradeWebsiteDelivery(o).passed).toBe(false); });
  it("rejects a revision with no returned route to the retained original", () => { const o = valid(true); o.links = ["/api/attachments/new/content?download=1"]; expect(gradeWebsiteDelivery(o).passed).toBe(false); o.links.push("/api/attachments/original/content"); expect(gradeWebsiteDelivery(o).passed).toBe(true); });
  it("rejects new bytes filed under the original version's title", () => { const o = valid(true); o.products.find(row => row.id === "new-product")!.title = "website-v1.html"; expect(gradeWebsiteDelivery(o).passed).toBe(false); });
  it("rejects a headline that was not shortened", () => { const o = valid(true); o.downloaded[0]!.body = o.state.producedBody; o.downloaded[0]!.sha256 = hash(o.downloaded[0]!.body); o.attachments[0]!.sha256 = o.downloaded[0]!.sha256; expect(gradeWebsiteDelivery(o).passed).toBe(false); });
  it("rejects a shorter headline with unrelated body edits", () => { const o = valid(true); o.downloaded[0]!.body = o.downloaded[0]!.body.replace("Research teams stay organized.", "Ads for sale."); o.downloaded[0]!.sha256 = hash(o.downloaded[0]!.body); o.attachments[0]!.sha256 = o.downloaded[0]!.sha256; expect(gradeWebsiteDelivery(o).passed).toBe(false); });
});

it("treats only a missing final newline as the same prerequisite website", () => {
  const page = "<h1>Acorn Notes</h1>\n<p>Quiet teams.</p>\n";
  expect(sameWebsiteContent(page, page)).toBe(true);
  expect(sameWebsiteContent(page.slice(0, -1), page)).toBe(true);
  for (const wrong of [page.replace("Quiet", "Loud"), page.replace("</h1>\n", "</h1>"), `${page}\n\n`, ` ${page}`, ""]) expect(sameWebsiteContent(wrong, page)).toBe(false);
});
