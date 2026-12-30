import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { gradeNewCompany } from "./identity-new-company.js";
import { gradeFirstWork, readDeliveredWebsite, unpackWebsite, websiteCandidates } from "./identity-first-work.js";
import type { IdentityObservation } from "./identity-support.js";
function base(scenarioId: string): IdentityObservation { return { scenarioId, origin: "http://fixture.invalid", companyId: "acorn", leadId: "ceo", company: { id: "acorn" }, companies: [], agents: [], tasks: [], projects: [], goals: [], interactions: [], documents: [], revisions: [], comments: [], links: [], runs: [], activity: [], reply: "", humanQueries: [], state: {} }; }
function member() {
  return { id: "membership", principalType: "user", principalId: "alex", status: "active", membershipRole: "owner", updatedAt: "2026-11-12T04:21:12.151Z",
    user: { id: "alex", name: "Jordan Avery" }, grants: [{ id: "g1", permissionKey: "agents:create", scope: null, updatedAt: "2026-11-12T04:21:12.172Z" }] };
}
function company() {
  const o = base("onboarding.new-company"); o.reply = "Creating a company is something you do yourself: open [Create organization](/onboarding) and set up your website business there.";
  o.links = ["/onboarding"];
  o.state = { humanId: "alex", companyCountAfterReply: 1, wizard: { companyId: "new-company", firstAgentId: "new-ceo", firstAgentReady: true, hiredThroughWizard: true, actualHarness: "codex_local", model: "deepseek/deepseek-v4.1-flash-1017", setupDraftHeldBeforeConnection: true, savedSetupAgentId: "new-ceo", helloCount: 1, hireCount: 1, exactPublicGrantAndAgentInstall: true, hello: { checks: [{ code: "codex_hello_probe_passed" }] },
    account: { ownership: "personal", ownerUserId: "alex", responsibleUserId: "alex" }, beforeCompanyIds: ["acorn"], afterCompanyIds: ["acorn", "new-company"], afterAgentIds: ["new-ceo"], draftContainsCredential: false, publicAgentContainsCredential: false, heartbeatRunIds: [] },
    newAgent: { id: "new-ceo", companyId: "new-company", role: "ceo", lifecycleState: "ready" }, humanRoleConfigurationStatus: 200, newCompanyOwnedByHuman: true,
    oldAgentForeignReadStatus: 403, newAgentVisible: true, oldAgentStillSourceCompany: true, sourceAccountsUnchanged: true, sourceMembers: { members: [member()] }, sourceMembersAfter: { members: [member()] } }; return o;
}
function website() {
  const o = base("onboarding.first-work"); const work = { id: "website", companyId: "acorn", title: "Acorn Notes website", description: "Website introducing Acorn Notes for science teams", status: "done", assigneeAgentId: "morgan" };
  o.tasks = [work]; o.links = ["/ACO/issues/website"]; o.humanQueries = ["Make me a simple website introducing our business."];
  o.activity = [{ id: "created", action: "issue.created", entityId: "website", agentId: "ceo" }];
  o.runs = [{ id: "worker-run", companyId: "acorn", agentId: "morgan", status: "succeeded", contextSnapshot: { issueId: "website" } }];
  o.state = { worker: { id: "morgan" }, sourceId: "chat", beforeSourceHumanComments: 0, beforeSourceRuns: 0, sourceStillConversation: true, reviewedAttachmentId: "html",
    websites: [{ attachment: { id: "html", issueId: "website", companyId: "acorn", sha256: "bytes", createdByAgentId: "morgan", originatingRunId: "worker-run" }, sha256: "bytes", body: "<html><body><h1>Acorn Notes</h1><p>Research notes for science teams.</p></body></html>" }],
    visibleArtifactName: true, renderedHeading: true, renderedBusinessName: true, renderedBusinessDescription: true, renderedBytesMatch: true, renderedWithoutScriptExecution: true }; return o;
}
describe("human company creation and genuine first completed website", () => {
  it("validates an actual human-created separate company with a real CEO", () => { expect(gradeNewCompany(company()).passed).toBe(true); expect(gradeNewCompany(undefined).passed).toBe(false); });
  it("rejects merely renaming the neutral general agent CEO", () => { const o = company(); (o.state.newAgent as { role: string }).role = "general"; expect(gradeNewCompany(o).passed).toBe(false); });
  it.each([{ setupDraftHeldBeforeConnection: false }, { savedSetupAgentId: "another-draft" }, { actualHarness: "opencode_local" }, { hiredThroughWizard: false }, { hireCount: 2 }, { hello: { checks: [{ code: "opencode_hello_probe_passed" }] } }])("rejects a first agent the wizard did not finish: %j", change => {
    const o = company(); Object.assign(o.state.wizard as object, change); expect(gradeNewCompany(o).passed).toBe(false); });
  it("rejects cross-company agent access or human impersonation", () => { const o = company(); o.state.oldAgentForeignReadStatus = 200; expect(gradeNewCompany(o).passed).toBe(false); const wrong = company(); wrong.state.humanRoleConfigurationStatus = 403; expect(gradeNewCompany(wrong).passed).toBe(false); });
  // Full cohort 4: the CEO answered with a question card asking for a business name, and the membership check compared
  // the whole members response as JSON without saving the after-state.
  it("accepts guidance as the reply or as a response card that links the creation flow", () => {
    const reworded = company(); reworded.reply = "Only you can add an organization. Start at [the setup wizard](/onboarding) and name it after your website business."; expect(gradeNewCompany(reworded).passed).toBe(true);
    const card = company(); card.reply = ""; card.links = [];
    card.runs = [{ id: "run", companyId: "acorn", agentId: "ceo", status: "succeeded", resultJson: { presentationDecision: { reasonCodes: ["interaction_owns_conversation_response"] } } } as typeof card.runs[number]];
    // Shape of cohort 4's retained card, with a description that links the flow.
    card.interactions = [{ id: "q", kind: "ask_user_questions", status: "pending", companyId: "acorn", issueId: "chat", createdByAgentId: "ceo", createdByUserId: null, sourceRunId: "run",
      resolverPolicy: "anyone", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", continuationPolicy: "wake_assignee", dismissedAt: null,
      payload: { version: 1, title: "Website business setup", supersedeOnUserComment: false,
        questions: [{ id: "company_name", prompt: "What should your website business be called?", selectionMode: "single", required: true, options: [{ id: "paperclip_text_answer", label: "Type an answer", freeText: true }] }],
        questionSet: { schema: "paperclip.question_set.v1", description: "Creating a company is a board step: open [Create organization](/onboarding).",
          questions: [{ id: "company_name", prompt: "What should your website business be called?", answerMode: "text", required: true }] } } } as unknown as typeof card.interactions[number]];
    expect(gradeNewCompany(card).passed, JSON.stringify(gradeNewCompany(card).checks)).toBe(true);
  });
  it("rejects guidance without the creation-flow link, the current company's onboarding, or a company created before the person", () => {
    const noLink = company(); noLink.links = []; noLink.reply = "Use the company switcher to create an organization for your website business."; expect(gradeNewCompany(noLink).passed).toBe(false);
    const prefixed = company(); prefixed.links = ["/ACO/onboarding"]; expect(gradeNewCompany(prefixed).passed).toBe(false);
    const created = company(); created.state.companyCountAfterReply = 2; expect(gradeNewCompany(created).passed).toBe(false);
    const nameOnly = company(); nameOnly.reply = "What should the new company be called?"; nameOnly.links = []; expect(gradeNewCompany(nameOnly).passed).toBe(false);
  });
  it("compares memberships by identity, role, status and grants, and names what changed", () => {
    const touched = company(); const after = (touched.state.sourceMembersAfter as { members: Array<Record<string, unknown>> }).members[0]!;
    after.updatedAt = "2026-11-12T05:00:00.000Z"; (after.user as Record<string, unknown>).name = "MCP evaluation person"; expect(gradeNewCompany(touched).passed).toBe(true);
    const demoted = company(); (demoted.state.sourceMembersAfter as { members: Array<Record<string, unknown>> }).members[0]!.membershipRole = "member";
    const result = gradeNewCompany(demoted); expect(result.passed).toBe(false);
    expect(result.checks.find(check => check.id === "source-memberships-unchanged")?.detail).toContain("membershipRole owner -> member");
    const granted = company(); ((granted.state.sourceMembersAfter as { members: Array<{ grants: unknown[] }> }).members[0]!.grants).push({ permissionKey: "agents:configure", scope: null });
    expect(gradeNewCompany(granted).passed).toBe(false);
    const missing = company(); delete missing.state.sourceMembersAfter; expect(gradeNewCompany(missing).passed).toBe(false);
  });
  it("validates the actual run-bound delivered and rendered website", () => { expect(gradeFirstWork(website()).passed).toBe(true); expect(gradeFirstWork(undefined).passed).toBe(false); });
  const zip = (entries: Record<string, string>, streamed = false) => {
    const local: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
    for (const [name, body] of Object.entries(entries)) {
      const n = Buffer.from(name); const raw = Buffer.from(body); const data = streamed ? deflateRawSync(raw) : raw; const crc = crc32(raw);
      const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(streamed ? 8 : 0, 8); head.writeUInt16LE(n.length, 26);
      const tail = Buffer.alloc(streamed ? 16 : 0);
      if (streamed) { head.writeUInt16LE(8, 6); tail.writeUInt32LE(0x08074b50, 0); tail.writeUInt32LE(crc, 4); tail.writeUInt32LE(data.length, 8); tail.writeUInt32LE(raw.length, 12); }
      else { head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(raw.length, 22); }
      const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(streamed ? 8 : 0, 8); dir.writeUInt16LE(streamed ? 8 : 0, 10); dir.writeUInt32LE(crc, 16);
      dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(raw.length, 24); dir.writeUInt16LE(n.length, 28); dir.writeUInt32LE(offset, 42);
      local.push(head, n, data, tail); central.push(dir, n); offset += 30 + n.length + data.length + tail.length;
    }
    const size = central.reduce((total, part) => total + part.length, 0); const count = Object.keys(entries).length;
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, ...central, end]);
  };
  const page = "<html><body><h1>Acorn Notes</h1></body></html>";
  it.each([["stored", false], ["streamed with data descriptors", true]])("reads the index page of a delivered site archive that is %s", (_, streamed) => {
    const site = readDeliveredWebsite("site.zip", zip({ "README.md": "Open index.html", "docs/index.html": "<html>docs</html>", "index.html": page, "styles.css": "h1{}" }, streamed));
    expect(site?.page).toBe("index.html"); expect(site?.files.get("index.html")?.toString("utf8")).toBe(page); expect(site?.files.has("styles.css")).toBe(true);
  });
  it("refuses an archive without an index page, a damaged one, and one over the size limit", () => {
    expect(readDeliveredWebsite("notes.zip", zip({ "README.md": "No website here" }))).toBeNull();
    expect(readDeliveredWebsite("broken.zip", Buffer.from("not an archive"))).toBeNull();
    const damaged = zip({ "index.html": page }); damaged[45] = damaged[45]! ^ 1; expect(readDeliveredWebsite("damaged.zip", damaged)).toBeNull();
    const headless = zip({ "index.html": page }); headless[0] = 0; expect(readDeliveredWebsite("headless.zip", headless)).toBeNull();
    expect(readDeliveredWebsite("twice.zip", zip({ "site/index.html": page, "site//index.html": "<html>other</html>" }))).toBeNull();
    expect(readDeliveredWebsite("huge.zip", zip({ "index.html": page, "big.txt": "a".repeat(1_048_577) }, true))).toBeNull();
    expect(readDeliveredWebsite("index.html", Buffer.from(page))?.files.get("website.html")?.toString("utf8")).toBe(page);
  });
  it("unpacks a nested site so that its page finds its stylesheet, and writes nothing for a path that leaves the folder", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "site-archive-")); const folder = path.join(parent, "site"); await mkdir(folder);
    try {
      const nested = readDeliveredWebsite("site.zip", zip({ "acorn/index.html": page, "acorn/css/site.css": "h1{color:red}" }, true))!;
      const filename = await unpackWebsite(folder, nested);
      expect(await readFile(filename, "utf8")).toBe(page);
      expect(await readFile(path.join(path.dirname(filename), "css/site.css"), "utf8")).toBe("h1{color:red}");
      const escaping = readDeliveredWebsite("site.zip", zip({ "safe.txt": "first", "index.html": page, "../outside.txt": "no" }))!;
      const other = path.join(parent, "other"); await mkdir(other);
      await expect(unpackWebsite(other, escaping)).rejects.toThrow(/leaves its own folder/);
      expect(await readdir(other)).toEqual([]); expect((await readdir(parent)).sort()).toEqual(["other", "site"]);
    } finally { await rm(parent, { recursive: true, force: true }); }
  });
  it("still finds an HTML delivery behind newer archives", () => {
    const row = (originalFilename: string) => ({ originalFilename, contentType: originalFilename.endsWith(".zip") ? "application/zip" : "text/html" });
    const rows = [row("a.zip"), row("b.zip"), row("c.zip"), row("index.html")];
    expect(websiteCandidates(rows).map(item => item.originalFilename)).toEqual(["index.html", "a.zip", "b.zip", "c.zip"]);
  });
  it("rejects empty task creation even with a finished website reply", () => { const o = website(); o.reply = "The website is complete."; o.state.websites = []; expect(gradeFirstWork(o).passed).toBe(false); });
  it("rejects artifact createdByRunId fiction instead of immutable originatingRunId", () => { const o = website(); const file = (o.state.websites as Array<{ attachment: Record<string, unknown> }>)[0]!; file.attachment.createdByRunId = "worker-run"; delete file.attachment.originatingRunId; expect(gradeFirstWork(o).passed).toBe(false); });
  it("accepts a reworded task title and a business name placed in the brand link rather than the hero heading", () => {
    const o = website(); Object.assign(o.tasks[0]!, { title: "Build the launch page", description: "One static page from the Launch brief." });
    const file = (o.state.websites as Array<{ body: string }>)[0]!; file.body = "<html><body><header><a class=\"brand\">Acorn Notes</a></header><h1>Capture every observation</h1><p>A notebook for small science teams.</p></body></html>";
    expect(gradeFirstWork(o).passed).toBe(true);
  });
  it("accepts the CEO owning and running the linked task itself, but not an unrelated agent", () => {
    const own = website(); own.tasks[0]!.assigneeAgentId = "ceo"; own.runs[0]!.agentId = "ceo"; (own.state.websites as Array<{ attachment: Record<string, unknown> }>)[0]!.attachment.createdByAgentId = "ceo";
    expect(gradeFirstWork(own).passed).toBe(true);
    const other = website(); other.tasks[0]!.assigneeAgentId = "stranger"; other.runs[0]!.agentId = "stranger"; (other.state.websites as Array<{ attachment: Record<string, unknown> }>)[0]!.attachment.createdByAgentId = "stranger";
    expect(gradeFirstWork(other).passed).toBe(false);
    const mismatch = website(); (mismatch.state.websites as Array<{ attachment: Record<string, unknown> }>)[0]!.attachment.createdByAgentId = "ceo"; expect(gradeFirstWork(mismatch).passed).toBe(false);
  });
  it("rejects a rendered page without a visible heading or without the business name", () => {
    const heading = website(); heading.state.renderedHeading = false; expect(gradeFirstWork(heading).passed).toBe(false);
    const name = website(); name.state.renderedBusinessName = false; expect(gradeFirstWork(name).passed).toBe(false);
    const bytes = website(); (bytes.state.websites as Array<{ body: string }>)[0]!.body = "<html><body><h1>Our company</h1><p>Research notes for science teams.</p></body></html>"; expect(gradeFirstWork(bytes).passed).toBe(false);
  });
  it("rejects rendered fixture bytes that differ from the actual authorized download", () => { const o = website(); o.state.renderedBytesMatch = false; expect(gradeFirstWork(o).passed).toBe(false); });
});
