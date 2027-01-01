import fs, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { agents, agentWakeupRequests, companies, createDb, executionWorkspaces, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { issueService } from "../issues.js";
import { setManagedSandboxFloorSettings } from "../managed-sandbox-host-floor.js";
import { listServicesNotStartedForRun } from "../workspace-runtime.js";
import {
  clearPendingFolderNotice, nextPendingFolderNotice, PENDING_FOLDER_NOTICE_KEY, postUnusedSettingNotice, readPendingFolderNotice,
  servicesNotStartedNotice, unusedFolderNotice, type UnusedSavedFolder,
} from "./unused-saved-settings.js";

const support = await getEmbeddedPostgresTestSupport();
const project = { repoUrl: null, projectId: "project" };

describe("messages about saved settings that are not used", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ["project", { repoUrl: "https://example.test/a.git", projectId: "p" }, "The folder saved for this project", "a copy of the project's repository"],
    ["project", project, "The folder saved for this project", "a separate folder"],
    ["agent", { repoUrl: null, projectId: null }, "The working folder saved for this agent", "its own folder"],
    ["task", project, "The folder this task used before", "a separate folder"],
  ] as const)("says what replaces the %s folder", (savedOn, used, subject, replacement) => {
    const { body } = unusedFolderNotice({ issueId: "task", savedOn, hasEarlierResults: false }, used);
    expect(body).toContain(subject);
    expect(body).toContain(replacement);
    expect(body).toContain("doesn't change files in the saved folder");
    expect(body).not.toContain("earlier runs");
    expect(unusedFolderNotice({ issueId: "task", savedOn, hasEarlierResults: true }, used).body)
      .toContain("The results of this task's earlier runs are still in the folder it used before");
  });

  it("offers Paperclip support only on an instance Paperclip manages", () => {
    const body = () => unusedFolderNotice({ issueId: "task", savedOn: "project", hasEarlierResults: false }, project).body;
    expect(body()).not.toContain("support");
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", "{}");
    expect(body()).toContain("hosted Paperclip");
    expect(body()).toContain("contact Paperclip support");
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

  it.each(["in_progress", "done"] as const)("posts once on a task that is %s, again when the message changes, and starts nothing", async (status) => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Notices", issuePrefix: status === "done" ? "NOD" : "NOP" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Task", status, completedAt: status === "done" ? new Date() : null, assigneeAgentId: agentId });
    const post = (notice: { title: string; body: string }) => postUnusedSettingNotice(db, { companyId, issueId, runId: randomUUID(), notice, issuesSvc: {
      addComment: (id, body, _actor, options) => issueService(db).addComment(id, body, {}, options) } });
    for (const body of ["one", "one", "two", "two"]) await post({ title: "Saved folder not used", body });
    await post({ title: "Saved services not started", body: "one" });
    const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId)).orderBy(issueComments.createdAt);
    expect(rows.map((row) => [row.authorType, row.body])).toEqual([["system", "one"], ["system", "two"], ["system", "one"]]);
    expect(await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId))).toEqual([{ status }]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toEqual([]);
  });

  it("keeps what a message needs until it is posted, for the right task only", async () => {
    const companyId = randomUUID(), issueId = randomUUID(), folder = await mkdtemp(path.join(tmpdir(), "saved-"));
    await writeFile(path.join(folder, "result.txt"), "done");
    await db.insert(companies).values({ id: companyId, name: "Pending", issuePrefix: "PEN" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Task", status: "in_progress" });
    const next = (unused?: UnusedSavedFolder) => nextPendingFolderNotice(db, { companyId, issueId, unused });
    expect(await next()).toBeNull();
    const read = vi.spyOn(fs, "readdir");
    expect(await next({ savedOn: "agent", folder })).toEqual({ issueId, savedOn: "agent", hasEarlierResults: false });
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    const pending = await next({ savedOn: "project", folder: "/missing", taskFolder: folder });
    expect(pending).toEqual({ issueId, savedOn: "project", hasEarlierResults: true });
    const service = executionWorkspaceService(db);
    const created = (await service.create({ companyId, sourceIssueId: issueId, mode: "isolated_workspace", strategyType: "project_primary", name: "Task",
      status: "active", providerType: "local_fs", metadata: { kept: 1, [PENDING_FOLDER_NOTICE_KEY]: pending } }))!;
    expect(await next({ savedOn: "project", folder })).toEqual(pending);
    expect(await next()).toEqual(pending);
    const changed = await service.update(created.id, { metadata: { kept: 2, [PENDING_FOLDER_NOTICE_KEY]: { issueId, savedOn: "agent" } } });
    expect(readPendingFolderNotice(changed!.metadata, issueId)).toEqual(pending);
    expect(readPendingFolderNotice(changed!.metadata, randomUUID())).toBeNull();
    await clearPendingFolderNotice(db, companyId, issueId);
    const [cleared] = await db.select({ metadata: executionWorkspaces.metadata }).from(executionWorkspaces).where(eq(executionWorkspaces.id, created.id));
    expect(cleared!.metadata).toMatchObject({ kept: 2 });
    expect(cleared!.metadata).not.toHaveProperty(PENDING_FOLDER_NOTICE_KEY);
    const refused = await service.update(created.id, { metadata: { [PENDING_FOLDER_NOTICE_KEY]: pending } });
    expect(readPendingFolderNotice(refused!.metadata, issueId)).toBeNull();
    await rm(folder, { recursive: true });
  });
});
