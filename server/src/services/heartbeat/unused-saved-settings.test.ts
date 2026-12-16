import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { agents, companies, createDb, issueComments, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { issueService } from "../issues.js";
import { setManagedSandboxFloorSettings } from "../managed-sandbox-host-floor.js";
import { listServicesNotStartedForRun } from "../workspace-runtime.js";
import { postUnusedSettingNotice, servicesNotStartedNotice, unusedFolderNotice, unusedFolderText } from "./unused-saved-settings.js";

const support = await getEmbeddedPostgresTestSupport();
const project = { repoUrl: null, projectId: "project" };

describe("messages about saved settings that are not used", () => {
  let folder = "";
  beforeEach(async () => { folder = await mkdtemp(path.join(tmpdir(), "saved-")); });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(folder, { recursive: true, force: true }); });

  it.each([
    ["project", { repoUrl: "https://example.test/a.git", projectId: "p" }, "The folder saved for this project", "a copy of the project's repository"],
    ["project", project, "The folder saved for this project", "a separate folder for the project"],
    ["agent", { repoUrl: null, projectId: null }, "The working folder saved for this agent", "its own folder"],
    ["task", project, "The folder this task used before", "a separate folder for the project"],
  ] as const)("says what replaces the %s folder without naming it", async (savedOn, used, subject, replacement) => {
    await writeFile(path.join(folder, "notes.txt"), "work");
    const notice = (await unusedFolderNotice({ savedOn, folder }, used))!;
    expect(notice.body).toContain(subject);
    expect(notice.body).toContain(replacement);
    expect(`${notice.body} ${unusedFolderText({ savedOn, folder }, used)}`).not.toContain(folder);
    expect(notice.body).toContain("are still there");
    expect(notice.body).not.toContain("earlier runs");
  });

  it("says the results of earlier runs are in the earlier folder only when the task worked there", async () => {
    await writeFile(path.join(folder, "result.txt"), "done");
    expect((await unusedFolderNotice({ savedOn: "project", folder: "/missing", taskFolder: folder }, project))!.body)
      .toContain("including the results of this task's earlier runs");
  });

  it("says nothing on the task when there are no files to miss", async () => {
    expect(await unusedFolderNotice({ savedOn: "project", folder }, project)).toBeNull();
    expect(await unusedFolderNotice({ savedOn: "project", folder: path.join(folder, "missing"), taskFolder: folder }, project)).toBeNull();
  });

  it("offers Paperclip support only on an instance Paperclip manages", async () => {
    await writeFile(path.join(folder, "notes.txt"), "work");
    expect((await unusedFolderNotice({ savedOn: "project", folder }, project))!.body).not.toContain("support");
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", "{}");
    const hosted = (await unusedFolderNotice({ savedOn: "project", folder }, project))!.body;
    expect(hosted).toContain("hosted Paperclip");
    expect(hosted).toContain("contact Paperclip support");
  });

  it("names only the services that were set to start and are not started", async () => {
    const config = { workspaceRuntime: { services: [{ name: "web", command: "x" }, { name: "db", command: "y" }] }, serviceStates: { "1": "stopped" } };
    expect(await listServicesNotStartedForRun(config)).toEqual([]);
    const restore = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
    try { expect(await listServicesNotStartedForRun(config)).toEqual(["web"]); } finally { restore(); }
    expect(servicesNotStartedNotice([])).toBeNull();
    expect(servicesNotStartedNotice(["web"])!.body).toContain("web");
  });
});

describe.skipIf(!support.supported)("posting a message about unused settings", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startEmbeddedPostgresTestDatabase("unused-settings-"); db = createDb(temporary.connectionString); }, 60_000);
  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  it("posts once per task, and again when the message changes", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Notices", issuePrefix: "NOT" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Task", status: "in_progress", assigneeAgentId: agentId });
    const post = (notice: { title: string; body: string }) => postUnusedSettingNotice(db, { companyId, issueId, runId: randomUUID(), notice, issuesSvc: {
      addComment: (id, body, _actor, options) => issueService(db).addComment(id, body, {}, options) } });
    for (const body of ["one", "one", "two", "two"]) await post({ title: "Saved folder not used", body });
    await post({ title: "Saved services not started", body: "one" });
    const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId)).orderBy(issueComments.createdAt);
    expect(rows.map((row) => [row.authorType, row.body])).toEqual([["system", "one"], ["system", "two"], ["system", "one"]]);
  });
});
