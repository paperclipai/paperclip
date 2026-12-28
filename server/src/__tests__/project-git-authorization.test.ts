import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { createDb, agents, agentWakeupRequests, authUsers, companyMemberships, connectionGrants, executionWorkspaces, heartbeatRuns, instanceUserRoles, issues, projectAccessMembers, projects, projectWorkspaces, resourceLifecycleEvents, runIdentityContexts, toolConnectionInstalls, toolConnections } from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { ghFetch } from "../services/github-fetch.js";
import { issueRoutes } from "../routes/issues.js";
import { createPostgresWakeQueueAdapter } from "../modules/wake-queue/adapters/postgres.js";
import { createReleaseIssueExecution } from "../modules/wake-queue/application/use-cases.js";
import { projectRoutes } from "../routes/projects.js";
import { createGitHubWorkspaceDeliveryResolver } from "../services/github-workspace-delivery.js";
import { setCloudRuntimeConfigSnapshot } from "../services/cloud-runtime-config-snapshot.js";
import { recoveryService } from "../services/recovery/service.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { ensureProjectGitAuthorization, requestProjectGitAuthorization } from "../services/project-git-authorization-request.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { projectGitAuthorizationService } from "../services/project-git-authorization.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { errorHandler } from "../middleware/index.js";
import { githubCredentialsFixture } from "./helpers/github-credentials-fixture.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
const vault = vi.hoisted(() => ({
  resolveUserSecretValue: vi.fn(async (_company: string, input: { responsibleUserId: string }) => ({ value: `test-token-${input.responsibleUserId}` })),
  resolveSecretValue: vi.fn(async () => "test-dedicated-token"),
}));
vi.mock("../services/secrets.js", () => ({ secretService: () => vault }));
vi.mock("../services/github-fetch.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/github-fetch.js")>(),
  ghFetch: vi.fn(async () => new Response(null, { status: 404 })),
}));
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_PROJECT_GIT_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("explicit project Git authorization", () => {
  let db: ReturnType<typeof createDb>, database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const { seed, grant, switchTo } = githubCredentialsFixture(() => db);
  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("paperclip-project-git-authorization-");
    db = createDb(external ?? database!.connectionString);
    await db.insert(authUsers).values(["A", "B"].map(id => ({
      id, name: id, email: `${id}@example.invalid`, createdAt: new Date(), updatedAt: new Date(),
    })));
  }, 30_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); }, 60_000);
    async function projectAuthorizationFixture() {
      const input = await seed();
      const selected = await grant(input, "A");
      const [project] = await db.insert(projects).values({ companyId: input.companyId, name: "Authorized project" }).returning();
      const [workspace] = await db.insert(projectWorkspaces).values({ companyId: input.companyId, projectId: project.id,
        name: "Repository", repoUrl: "https://github.com/fixture/project.git" }).returning();
      await db.update(issues).set({ projectId: project.id, projectWorkspaceId: workspace.id }).where(eq(issues.id, input.issueId));
      await db.insert(toolConnectionInstalls).values({ companyId: input.companyId, connectionId: selected.connectionId, targetType: "company", targetId: input.companyId });
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, selected.id));
      await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        lastAccessRefreshAt: "2020-01-01T00:00:00Z", repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: true }] } } }).where(eq(connectionGrants.id, selected.id));
      const service = projectGitAuthorizationService(db);
      const request = { companyId: input.companyId, projectId: project.id, workspaceId: workspace.id };
      return { input, selected, project, workspace, service, request, scope: { projectId: project.id } };
    }
    function configureCloudConsent(origin = "https://cloud.example.invalid") {
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "fixture-tenant-token");
      vi.stubEnv("PAPERCLIP_CLOUD_API_ORIGIN", origin);
      vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", "fixture-stack");
      vi.stubEnv("PAPERCLIP_STACK_SLUG", "fixture-stack");
      const managed = (enabled: boolean) => {
        vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", JSON.stringify({ v: 1, mode: "cloud", catalogVersion: "test",
          features: { enableOwnerInstanceAdmin: enabled }, plugins: { autoInstall: [] } }));
      };
      managed(true);
      setCloudRuntimeConfigSnapshot({ version: 1, revision: 0, config: null });
      return managed;
    }
    it("uses project consent for private delivery checks and rechecks revocation without a task", async () => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      await db.update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, f.project.id));
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.input.runId));
      const head = "a".repeat(40);
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-token-A");
        return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: head } });
      });
      const resolve = createGitHubWorkspaceDeliveryResolver(db, { fetch });
      const input = { companyId: f.input.companyId, repoUrl: f.workspace.repoUrl, headSha: head,
        destinationRef: "refs/heads/main", projectSource: { projectId: f.project.id, workspaceId: f.workspace.id } };
      expect(await resolve(input)).toMatchObject({ status: "delivered" });
      expect(fetch).toHaveBeenCalledTimes(1);
      await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
      expect(await resolve(input)).toMatchObject({ status: "unknown" });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    it.each(["missing consent", "different repository", "different company", "different project"])("retains delivery with %s without exporting credentials", async fault => {
      const f = await projectAuthorizationFixture();
      if (fault !== "missing consent") await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      vault.resolveUserSecretValue.mockClear();
      const fetch = vi.fn<typeof globalThis.fetch>();
      const credentialProvider = vi.fn(async () => ({ token: "legacy-token", source: "company_secret" as const, secretName: "GITHUB_TOKEN" }));
      const resolve = createGitHubWorkspaceDeliveryResolver(db, { fetch, credentialProvider });
      expect(await resolve({ companyId: fault === "different company" ? randomUUID() : f.input.companyId,
        repoUrl: fault === "different repository" ? "https://github.com/other/repo" : f.workspace.repoUrl,
        headSha: "a".repeat(40), destinationRef: "refs/heads/main",
        projectSource: { projectId: fault === "different project" ? randomUUID() : f.project.id, workspaceId: f.workspace.id },
      })).toMatchObject({ status: "unknown" });
      expect(fetch).not.toHaveBeenCalled();
      expect(credentialProvider).not.toHaveBeenCalled();
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it("checks public project delivery anonymously without acquiring a different credential", async () => {
      const f = await projectAuthorizationFixture();
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.selected.id));
      await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: false }] } } }).where(eq(connectionGrants.id, f.selected.id));
      const head = "a".repeat(40);
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: head } });
      });
      const credentialProvider = vi.fn(async () => ({ token: "legacy-token", source: "company_secret" as const, secretName: "GITHUB_TOKEN" }));
      vault.resolveUserSecretValue.mockClear();
      const resolve = createGitHubWorkspaceDeliveryResolver(db, { fetch, credentialProvider });
      expect(await resolve({ companyId: f.input.companyId, repoUrl: f.workspace.repoUrl, headSha: head,
        destinationRef: "refs/heads/main", projectSource: { projectId: f.project.id, workspaceId: f.workspace.id },
      })).toMatchObject({ status: "delivered" });
      expect(credentialProvider).not.toHaveBeenCalled();
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it("uses explicit project consent without a task and journals consent changes", async () => {
      const f = await projectAuthorizationFixture();
      await expect(f.service.resolve(f.request, f.scope)).rejects.toThrow("Authorize this project");
      expect(await f.service.read(f.input.companyId, f.project.id, "B")).toMatchObject({ options: [] });
      await expect(f.service.set(f.input.companyId, f.project.id, "B", f.selected.id)).rejects.toThrow("own active");
      const saved = await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      expect(saved).toMatchObject({ grantId: f.selected.id, authorizedByUserId: "A" });
      expect(JSON.stringify(saved)).not.toContain("test-token");
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.input.runId));
      await db.update(issues).set({ responsibleUserId: "B" }).where(eq(issues.id, f.input.issueId));
      expect(await f.service.resolve(f.request, f.scope)).toBe("test-token-A");
      expect((await db.select().from(resourceLifecycleEvents).where(eq(resourceLifecycleEvents.resourceId, f.project.id))).length).toBeGreaterThan(0);
      await f.service.set(f.input.companyId, f.project.id, "A", null);
      await expect(f.service.resolve(f.request, f.scope)).rejects.toThrow("Authorize this project");
    });
    it("offers only the viewer's connections that cover all private project sources", async () => {
      const f = await projectAuthorizationFixture();
      const alternate = await grant(f.input, "A");
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, alternate.id));
      await db.insert(toolConnectionInstalls).values({ companyId: f.input.companyId, connectionId: alternate.connectionId,
        targetType: "company", targetId: f.input.companyId });
      await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        lastAccessRefreshAt: "2020-01-01T00:00:00Z", repositories: [
          { id: "1", fullName: "fixture/project", installationId: "1", private: true },
          { id: "2", fullName: "fixture/second", installationId: "1", private: true },
        ] } } }).where(eq(connectionGrants.id, alternate.id));
      await db.insert(projectWorkspaces).values({ companyId: f.input.companyId, projectId: f.project.id,
        name: "Second", repoUrl: "https://github.com/fixture/second.git" });
      expect((await f.service.options(f.input.companyId, "A")).map(option => option.grantId)).toHaveLength(2);
      expect((await f.service.read(f.input.companyId, f.project.id, "A")).options.map(option => option.grantId)).toEqual([alternate.id]);
    });
    it.each([
      "https://gitlab.com/fixture/other.git", "https://bitbucket.org/fixture/other.git",
      "ssh://git@gitlab.com/fixture/other.git", "git@bitbucket.org:fixture/other.git",
    ])("keeps GitHub consent usable alongside an unrelated repository: %s", async repoUrl => {
      const f = await projectAuthorizationFixture();
      const [unrelated] = await db.insert(projectWorkspaces).values({ companyId: f.input.companyId, projectId: f.project.id,
        name: "Other host", repoUrl }).returning();
      expect((await f.service.read(f.input.companyId, f.project.id, "A")).options.map(option => option.grantId)).toEqual([f.selected.id]);
      expect(await f.service.requiresAuthorization(f.input.companyId, f.project.id)).toBe(true);
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      expect((await f.service.read(f.input.companyId, f.project.id, "A")).authorizedRepositoryIds).toEqual(["1"]);
      expect(await f.service.requiresAuthorization(f.input.companyId, f.project.id)).toBe(false);
      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve({ ...f.request, workspaceId: unrelated.id }, f.scope)).rejects.toThrow("GitHub repository URL");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
      await f.service.set(f.input.companyId, f.project.id, "A", null);
      expect((await f.service.read(f.input.companyId, f.project.id, "A")).options.map(option => option.grantId)).toEqual([f.selected.id]);
    });
    it("limits saved coverage to project sources and repositories visible to the viewer", async () => {
      const f = await projectAuthorizationFixture();
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.selected.id));
      await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        repositories: [
          { id: "1", fullName: "fixture/project", installationId: "1", private: true },
          { id: "2", fullName: "fixture/new-source", installationId: "1", private: true },
          { id: "3", fullName: "fixture/hidden", installationId: "1", private: true },
        ] } } }).where(eq(connectionGrants.id, f.selected.id));
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      expect((await f.service.read(f.input.companyId, f.project.id, "B")).authorizedRepositoryIds).toEqual(["1"]);
      const viewerGrant = await grant(f.input, "B");
      const [viewer] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, viewerGrant.id));
      await db.insert(toolConnectionInstalls).values({ companyId: f.input.companyId, connectionId: viewerGrant.connectionId,
        targetType: "company", targetId: f.input.companyId });
      await db.update(connectionGrants).set({ providerTenant: { ...viewer.providerTenant, github: { ...viewer.providerTenant!.github!,
        repositories: [{ id: "2", fullName: "fixture/new-source", installationId: "1", private: true }] } } }).where(eq(connectionGrants.id, viewerGrant.id));
      expect((await f.service.read(f.input.companyId, f.project.id, "B")).authorizedRepositoryIds).toEqual(["1", "2"]);
      await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
      expect((await f.service.read(f.input.companyId, f.project.id, "B")).authorizedRepositoryIds).toEqual([]);
    });
    // A storage plugin reconciling a new private project reads only this closed
    // reason, so it can ask for authorization instead of waiting.
    it("marks background refusals that need a person to authorize or reconnect GitHub, and no others", async () => {
      const refusal = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a refusal"); }, (error: unknown) => error);
      const f = await projectAuthorizationFixture();
      expect(await refusal(f.service.resolve(f.request, f.scope))).toMatchObject({
        status: 403, message: expect.stringContaining("Authorize this project"), hostCallRefusalReason: "git_authorization_required" });
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      const [workspace] = await db.insert(projectWorkspaces).values({ companyId: f.input.companyId, projectId: f.project.id,
        name: "Added repository", repoUrl: "https://github.com/fixture/added",
        metadata: { githubRepositoryUrl: "https://github.com/fixture/added", githubRepositoryPrivate: true } }).returning();
      expect(await refusal(f.service.resolve({ ...f.request, workspaceId: workspace.id }, f.scope))).toMatchObject({
        message: expect.stringContaining("does not include this repository"), hostCallRefusalReason: "git_authorization_required" });
      await db.update(projectWorkspaces).set({ metadata: { githubRepositoryUrl: "https://github.com/fixture/project",
        githubRepositoryPrivate: true } }).where(eq(projectWorkspaces.id, f.workspace.id));
      await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
      expect(await refusal(f.service.resolve(f.request, f.scope))).toMatchObject({
        message: expect.stringContaining("reconnect or select an authorization"), hostCallRefusalReason: "git_authorization_required" });
      // A refused scope is not a missing authorization: the plugin keeps treating it as a failure.
      expect(await refusal(f.service.resolve(f.request, { projectId: randomUUID() }))).not.toHaveProperty("hostCallRefusalReason");
    });
    it("rechecks the consenting user's project access before background credential export", async () => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      await db.update(projects).set({ visibility: "private" }).where(eq(projects.id, f.project.id));
      await db.insert(projectAccessMembers).values({ companyId: f.input.companyId, projectId: f.project.id, subjectType: "user", subjectId: "A" });
      expect(await f.service.resolve(f.request, f.scope)).toBe("test-token-A");
      await db.delete(projectAccessMembers).where(eq(projectAccessMembers.projectId, f.project.id));
      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve(f.request, f.scope)).rejects.toThrow("private");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it.each(["cloud_tenant", "session", "board_key"] as const)("rechecks %s Cloud owner elevation for consent on another user's private project", async source => {
      const f = await projectAuthorizationFixture();
      await db.update(projects).set({ visibility: "private", privacyOwnerUserId: "B" }).where(eq(projects.id, f.project.id));
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "fixture-tenant-token");
      vi.stubEnv("PAPERCLIP_CLOUD_API_ORIGIN", "https://cloud.example.invalid");
      vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", "fixture-stack");
      vi.stubEnv("PAPERCLIP_STACK_SLUG", "fixture-stack");
      const managed = (enabled: boolean) => vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", JSON.stringify({
        v: 1, mode: "cloud", catalogVersion: "test", features: { enableOwnerInstanceAdmin: enabled }, plugins: { autoInstall: [] },
      }));
      const portfolio = (role = "owner", stackSlug = "fixture-stack") => Response.json({ stacks: [{ stackSlug, role, isCurrent: true }] });
      const fetch = vi.fn(async () => portfolio());
      vi.stubGlobal("fetch", fetch); managed(true);
      const authorizationActor = { type: "board" as const, source, userId: "A", isInstanceAdmin: true };
      const authorize = async () => {
        const authority = await f.service.loadConsentAuthority("A", authorizationActor);
        return db.transaction(tx => projectGitAuthorizationService(tx as unknown as typeof db)
          .authorizeInteraction(f.input.companyId, f.project.id, "A", f.selected.id, authorizationActor, authority));
      };
      try {
        const app = express(); app.use(express.json());
        app.use((req, _res, next) => { req.actor = { type: "board", source, userId: "A",
          companyIds: [f.input.companyId], isInstanceAdmin: true }; next(); });
        app.use("/api", projectRoutes(db)); app.use(errorHandler);
        expect((await request(app).put(`/api/projects/${f.project.id}/git-authorization`).send({ grantId: f.selected.id })).status).toBe(200);
        expect(await f.service.resolve(f.request, f.scope)).toBe("test-token-A");
        await authorize();
        const cleanup = { ...f.scope, workspaceId: f.workspace.id, operation: "remove" as const };
        expect(await f.service.resolve(f.request, cleanup)).toBe("test-token-A");
        expect(fetch).toHaveBeenCalledWith(new URL("https://cloud.example.invalid/v1/tenant/portfolio"), expect.objectContaining({
          headers: expect.objectContaining({ "x-paperclip-cloud-user-id": "A", "x-paperclip-cloud-stack-id": "fixture-stack" }),
        }));
        // Stale local roles must never replace current Cloud authority.
        await db.insert(instanceUserRoles).values({ userId: "A", role: "instance_admin" });
        for (const denied of ["role", "setting", "unavailable", "stack"] as const) {
          managed(denied !== "setting");
          fetch.mockImplementation(async () => denied === "unavailable" ? new Response(null, { status: 503 })
            : portfolio(denied === "role" ? "admin" : "owner", denied === "stack" ? "different-stack" : "fixture-stack"));
          vault.resolveUserSecretValue.mockClear();
          await expect(f.service.resolve(f.request, cleanup)).rejects.toThrow("private");
          await expect(authorize()).rejects.toThrow("private");
          expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
        }
        await db.insert(projectAccessMembers).values({ companyId: f.input.companyId, projectId: f.project.id, subjectType: "user", subjectId: "A" });
        fetch.mockImplementation(async () => new Response(null, { status: 503 }));
        expect(await f.service.resolve(f.request, cleanup)).toBe("test-token-A");
      } finally {
        await db.delete(instanceUserRoles).where(eq(instanceUserRoles.userId, "A"));
        vi.unstubAllGlobals(); vi.unstubAllEnvs();
      }
    });
    it("does not lend background consent to a low-trust project", async () => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      await db.update(projects).set({ executionWorkspacePolicy: { authorizationPolicy: { trustBoundary: {
        mode: LOW_TRUST_REVIEW_PRESET, companyId: f.input.companyId, projectIds: [f.project.id],
      } } } }).where(eq(projects.id, f.project.id));
      vault.resolveUserSecretValue.mockClear();
      const lowTrust = await f.service.resolve(f.request, f.scope).catch((error: unknown) => error);
      expect(lowTrust).toMatchObject({ message: expect.stringContaining("low-trust") });
      // Reconnecting GitHub cannot fix a trust boundary, so this refusal carries no authorization reason.
      expect(lowTrust).not.toHaveProperty("hostCallRefusalReason");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it("uses the connection's current repository access for sources added after project authorization", async () => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      const [workspace] = await db.insert(projectWorkspaces).values({ companyId: f.input.companyId,
        projectId: f.project.id, name: "Added repository", repoUrl: "https://github.com/fixture/added",
        metadata: { githubRepositoryUrl: "https://github.com/fixture/added", githubRepositoryPrivate: true },
      }).returning();
      const request = { ...f.request, workspaceId: workspace.id };
      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve(request, f.scope)).rejects.toThrow("does not include this repository");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.selected.id));
      await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        repositoryCount: 2, repositories: [...saved.providerTenant!.github!.repositories!,
          { id: "2", fullName: "fixture/added", installationId: "1", private: true }],
      } } }).where(eq(connectionGrants.id, f.selected.id));
      expect(await f.service.resolve(request, f.scope)).toBe("test-token-A");
      await db.update(connectionGrants).set({ providerTenant: saved.providerTenant }).where(eq(connectionGrants.id, f.selected.id));
      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve(request, f.scope)).rejects.toThrow("does not include this repository");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it("never requests credentials or requires a connection for a known public repository", async () => {
      const f = await projectAuthorizationFixture();
      await db.update(projectWorkspaces).set({ metadata: { githubRepositoryUrl: "https://github.com/fixture/project", githubRepositoryPrivate: false } }).where(eq(projectWorkspaces.id, f.workspace.id));
      await db.update(connectionGrants).set({ providerTenant: null, status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
      vi.mocked(ghFetch).mockClear(); vault.resolveUserSecretValue.mockClear();
      expect(await f.service.resolve(f.request, f.scope)).toBeNull();
      expect(ghFetch).not.toHaveBeenCalled(); expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it.each(["inspect", "remove"] as const)("allows authorized %s after archive while denying provisioning and revoked consent", async operation => {
      const f = await projectAuthorizationFixture();
      await db.update(projectWorkspaces).set({ metadata: { githubRepositoryUrl: "https://github.com/fixture/project", githubRepositoryPrivate: true } })
        .where(eq(projectWorkspaces.id, f.workspace.id));
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      await db.update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, f.project.id));
      const scope = { ...f.scope, workspaceId: f.workspace.id, operation };
      expect(await f.service.resolve(f.request, scope)).toBe("test-token-A");
      vault.resolveUserSecretValue.mockClear();
      for (const deniedScope of [f.scope, { ...f.scope, operation }, { ...scope, operation: "prepare" as const },
        { ...scope, workspaceId: randomUUID() }, { ...scope, runId: f.input.runId, agentId: f.input.agentId }]) {
        await expect(f.service.resolve(f.request, deniedScope)).rejects.toThrow();
      }
      await expect(f.service.set(f.input.companyId, f.project.id, "A", f.selected.id)).rejects.toThrow("Active project");
      await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
      await expect(f.service.resolve(f.request, scope)).rejects.toThrow("authorization is unavailable");
      await f.service.set(f.input.companyId, f.project.id, "A", null);
      await expect(f.service.resolve(f.request, scope)).rejects.toThrow("Authorize this project");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it.each(["revoked", "disabled"])("ignores %s private catalog entries when the current repository is public", async stale => {
      const f = await projectAuthorizationFixture();
      if (stale === "revoked") await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
      else await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, f.selected.connectionId));
      const current = await grant(f.input, "A");
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, current.id));
      await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: false }] } } }).where(eq(connectionGrants.id, current.id));
      vault.resolveUserSecretValue.mockClear(); vi.mocked(ghFetch).mockClear();
      expect(await f.service.resolve(f.request, f.scope)).toBeNull();
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled(); expect(ghFetch).not.toHaveBeenCalled();
    });
    it.each([true, false])("uses refreshed catalog visibility after a repository becomes private=%s", async isPrivate => {
      const f = await projectAuthorizationFixture();
      await db.update(projectWorkspaces).set({ metadata: { githubRepositoryUrl: "https://github.com/fixture/project", githubRepositoryPrivate: !isPrivate } }).where(eq(projectWorkspaces.id, f.workspace.id));
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.selected.id));
      await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: isPrivate }] } } }).where(eq(connectionGrants.id, f.selected.id));
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      expect(await f.service.resolve(f.request, f.scope)).toBe(isPrivate ? "test-token-A" : null);
    });
    it("uses repository access refresh time rather than unrelated grant updates for conflicting active catalogs", async () => {
      const f = await projectAuthorizationFixture(), current = await grant(f.input, "A");
      for (const [id, privateValue, refreshedAt] of [[f.selected.id, true, "2020-01-01T00:00:00Z"], [current.id, false, "2021-01-01T00:00:00Z"]] as const) {
        const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, id));
        await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
          lastAccessRefreshAt: refreshedAt, repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: privateValue }] } } }).where(eq(connectionGrants.id, id));
      }
      await db.update(connectionGrants).set({ updatedAt: new Date() }).where(eq(connectionGrants.id, f.selected.id));
      expect(await f.service.resolve(f.request, f.scope)).toBeNull();
    });
    it("never lets a legacy catalog's OAuth update outrank an observed repository refresh", async () => {
      const f = await projectAuthorizationFixture(), legacy = await grant(f.input, "A");
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, legacy.id));
      await db.update(connectionGrants).set({ updatedAt: new Date(), providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: false }] } } }).where(eq(connectionGrants.id, legacy.id));
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      expect(await f.service.resolve(f.request, f.scope)).toBe("test-token-A");
    });
    it("discovers legacy URL-only public sources anonymously and defers unknown private sources", async () => {
      const f = await projectAuthorizationFixture();
      await db.update(projectWorkspaces).set({ repoUrl: "https://github.com/fixture/legacy" }).where(eq(projectWorkspaces.id, f.workspace.id));
      vi.mocked(ghFetch).mockResolvedValueOnce(Response.json({ full_name: "fixture/legacy", private: false }));
      expect(await f.service.resolve(f.request, f.scope)).toBeNull();
      const [, options] = vi.mocked(ghFetch).mock.calls.at(-1)!;
      expect(new Headers(options?.headers).has("Authorization")).toBe(false);
      await expect(f.service.resolve(f.request, f.scope)).rejects.toThrow("visibility is unavailable");
    });
    it.each(["grant", "connection", "membership", "repository", "archive"])("rechecks %s and never falls back to another grant", async change => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      await grant(f.input, "A");
      if (change === "grant") await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
      if (change === "connection") await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, f.selected.connectionId));
      if (change === "membership") await db.update(companyMemberships).set({ status: "suspended" }).where(eq(companyMemberships.companyId, f.input.companyId));
      if (change === "repository") await db.update(projectWorkspaces).set({ repoUrl: "https://github.com/fixture/other" }).where(eq(projectWorkspaces.id, f.workspace.id));
      if (change === "archive") await db.update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, f.project.id));
      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve(f.request, f.scope)).rejects.toThrow();
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it("uses the live foreground run rather than project consent and denies mismatched scopes", async () => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      await grant(f.input, "B");
      await switchTo(f.input, "B");
      expect(await f.service.resolve(f.request, { ...f.scope, runId: f.input.runId, agentId: f.input.agentId })).toBe("test-token-B");
      for (const scope of [undefined, { projectId: randomUUID() }, { ...f.scope, workspaceId: randomUUID() }]) {
        await expect(f.service.resolve(f.request, scope)).rejects.toThrow();
      }
      await expect(f.service.resolve({ ...f.request, workspaceId: randomUUID() }, f.scope)).rejects.toThrow();
      await expect(f.service.resolve({ ...f.request, companyId: randomUUID() }, f.scope)).rejects.toThrow();
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.input.runId));
      const preparation = { ...f.scope, workspaceId: f.workspace.id, operation: "prepare" as const };
      await expect(f.service.resolve(f.request, { ...preparation, runId: f.input.runId, agentId: f.input.agentId }))
        .rejects.toThrow("Active task run is unavailable");
      await expect(f.service.resolve(f.request, preparation)).resolves.toBe("test-token-A");
    });
    it.each(["configured", "bound"])("authorizes a %s workspace selected from another project, but not an unselected source", async selection => {
      const f = await projectAuthorizationFixture();
      const [taskProject] = await db.insert(projects).values({ companyId: f.input.companyId, name: "Task project" }).returning();
      const [bound] = selection === "bound" ? await db.insert(executionWorkspaces).values({
        companyId: f.input.companyId, projectId: f.project.id, projectWorkspaceId: f.workspace.id,
        sourceIssueId: f.input.issueId, name: "Selected workspace", mode: "isolated_workspace", strategyType: "git_worktree", status: "idle",
      }).returning() : [];
      await db.update(issues).set({ projectId: taskProject.id,
        projectWorkspaceId: selection === "configured" ? f.workspace.id : null,
        executionWorkspaceId: bound?.id ?? null,
      }).where(eq(issues.id, f.input.issueId));
      const scope = { ...f.scope, workspaceId: f.workspace.id, runId: f.input.runId, agentId: f.input.agentId };
      expect(await f.service.resolve(f.request, scope)).toBe("test-token-A");
      const [unselected] = await db.insert(projectWorkspaces).values({ companyId: f.input.companyId,
        projectId: f.project.id, name: "Unselected source", repoUrl: f.workspace.repoUrl,
      }).returning();
      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve({ ...f.request, workspaceId: unselected.id }, { ...scope, workspaceId: unselected.id })).rejects.toThrow();
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.input.runId));
      await expect(f.service.resolve(f.request, scope)).rejects.toThrow();
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it.each(["", "secret://fixture", "invalid\ntoken"])("rejects invalid transient credential material", async token => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      vault.resolveUserSecretValue.mockResolvedValueOnce({ value: token });
      await expect(f.service.resolve(f.request, f.scope)).rejects.toThrow("credential unavailable");
    });
    // A plugin stops waiting only when a person must act. A failed credential lookup
    // (refresh in progress, vault outage) leaves the authorization valid, so it stays retryable.
    it("asks for a reconnect only when the selected credential is missing, not when its lookup fails", async () => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      vault.resolveUserSecretValue.mockRejectedValueOnce(new Error("vault unavailable"));
      const transient = await f.service.resolve(f.request, f.scope).catch((error: unknown) => error);
      expect(transient).toMatchObject({ status: 403, message: expect.stringContaining("temporarily unavailable") });
      expect(transient).not.toHaveProperty("hostCallRefusalReason");
      vault.resolveUserSecretValue.mockResolvedValueOnce(null as never);
      expect(await f.service.resolve(f.request, f.scope).catch((error: unknown) => error)).toMatchObject({
        message: expect.stringContaining("reconnect the selected authorization"), hostCallRefusalReason: "git_authorization_required" });
      expect(await f.service.resolve(f.request, f.scope)).toBe("test-token-A");
    });
    it.each(["task", "source"])("checks access to the %s project before exporting foreground credentials", async privateProject => {
      const f = await projectAuthorizationFixture();
      const [taskProject] = await db.insert(projects).values({ companyId: f.input.companyId, name: "Task project" }).returning();
      await db.update(issues).set({ projectId: taskProject.id }).where(eq(issues.id, f.input.issueId));
      await db.update(projects).set({ visibility: "private" })
        .where(eq(projects.id, privateProject === "task" ? taskProject.id : f.project.id));
      vault.resolveUserSecretValue.mockClear();
      vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
      try {
        await expect(f.service.resolve(f.request, { ...f.scope, runId: f.input.runId, agentId: f.input.agentId })).rejects.toThrow();
        expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
      } finally { vi.unstubAllEnvs(); }
    });
    it("never lends project consent to low-trust foreground preparation", async () => {
      const f = await projectAuthorizationFixture();
      await f.service.set(f.input.companyId, f.project.id, "A", f.selected.id);
      await db.update(agents).set({
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            trustPreset: LOW_TRUST_REVIEW_PRESET,
            trustBoundary: {
              mode: LOW_TRUST_REVIEW_PRESET,
              companyId: f.input.companyId,
              projectIds: [f.project.id],
              allowedToolClasses: [],
            },
          },
        },
      }).where(eq(agents.id, f.input.agentId));
      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve(f.request, { ...f.scope, workspaceId: f.workspace.id, operation: "prepare", runId: f.input.runId, agentId: f.input.agentId })).rejects.toThrow("low-trust");
      await expect(f.service.resolve(f.request, { ...f.scope, runId: f.input.runId, agentId: f.input.agentId })).rejects.toThrow("low-trust");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it("allows controller-only foreground prepare for an in-boundary low-trust run while keeping non-prepare and out-of-boundary scopes denied", async () => {
      const f = await projectAuthorizationFixture();
      await db.update(agents).set({
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            trustPreset: LOW_TRUST_REVIEW_PRESET,
            trustBoundary: {
              mode: LOW_TRUST_REVIEW_PRESET,
              companyId: f.input.companyId,
              projectIds: [f.project.id],
            },
          },
        },
      }).where(eq(agents.id, f.input.agentId));
      const baseScope = { ...f.scope, workspaceId: f.workspace.id, runId: f.input.runId, agentId: f.input.agentId };
      expect(await f.service.resolve(f.request, { ...baseScope, operation: "prepare" })).toBe("test-token-A");
      const [identityAfterPrepare] = await db.select({ github: runIdentityContexts.github })
        .from(runIdentityContexts).where(eq(runIdentityContexts.runId, f.input.runId));
      expect((identityAfterPrepare?.github as { status?: string } | null)?.status).not.toBe("available");

      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve(f.request, { ...baseScope, operation: "inspect" })).rejects.toThrow("low-trust");
      await expect(f.service.resolve(f.request, { ...baseScope, operation: "remove" })).rejects.toThrow("low-trust");
      await expect(f.service.resolve(f.request, baseScope)).rejects.toThrow("low-trust");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();

      const [otherProject] = await db.insert(projects).values({ companyId: f.input.companyId, name: "Other project" }).returning();
      await db.update(agents).set({
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            trustPreset: LOW_TRUST_REVIEW_PRESET,
            trustBoundary: {
              mode: LOW_TRUST_REVIEW_PRESET,
              companyId: f.input.companyId,
              projectIds: [otherProject.id],
            },
          },
        },
      }).where(eq(agents.id, f.input.agentId));
      vault.resolveUserSecretValue.mockClear();
      await expect(f.service.resolve(f.request, { ...baseScope, operation: "prepare" })).rejects.toThrow("low-trust");
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    });
    it("requires a board project writer and grant owner on the consent route", async () => {
      const f = await projectAuthorizationFixture();
      function app(userId: string, agent = false) {
        const app = express(); app.use(express.json());
        app.use((req, _res, next) => { req.actor = agent ? { type: "agent", agentId: f.input.agentId, companyId: f.input.companyId }
          : { type: "board", source: "session", userId, companyIds: [f.input.companyId], isInstanceAdmin: true }; next(); });
        app.use("/api", projectRoutes(db)); app.use(errorHandler); return app;
      }
      const url = `/api/projects/${f.project.id}/git-authorization`;
      expect((await request(app("B")).put(url).send({ grantId: f.selected.id })).status).toBe(403);
      expect((await request(app("A", true)).put(url).send({ grantId: f.selected.id })).status).toBe(403);
      expect((await request(app("A")).put(url).send({ grantId: f.selected.id })).status).toBe(200);
      const read = await request(app("A")).get(url);
      expect(read.status).toBe(200); expect(JSON.stringify(read.body)).not.toContain("test-token");
      expect((await request(app("A")).put(url).send({ grantId: null })).status).toBe(200);
    });

    it("offers only the viewer's existing connections before project creation", async () => {
      const f = await projectAuthorizationFixture();
      const options = await f.service.options(f.input.companyId, "A");
      expect(options).toEqual([expect.objectContaining({ grantId: f.selected.id, repositoryIds: ["1"] })]);
      expect(await f.service.options(f.input.companyId, "B")).toEqual([]);
      expect(JSON.stringify(options)).not.toContain("test-token");
    });
    it("saves explicit background consent with the new project before publishing lifecycle work", async () => {
      const f = await projectAuthorizationFixture();
      const app = express(); app.use(express.json());
      app.use((req, _res, next) => { req.actor = { type: "board", source: "session", userId: "A", companyIds: [f.input.companyId], isInstanceAdmin: true }; next(); });
      app.use("/api", projectRoutes(db)); app.use(errorHandler);
      const response = await request(app).post(`/api/companies/${f.input.companyId}/projects`).send({
        name: "Private source", gitAuthorizationGrantId: f.selected.id,
        workspace: { name: "fixture/project", repoUrl: "https://github.com/fixture/project.git",
          metadata: { githubRepositoryPrivate: true, githubRepositoryUrl: "https://github.com/fixture/project.git" } },
      });
      expect(response.status).toBe(201);
      const [saved] = await db.select().from(projects).where(eq(projects.id, response.body.id));
      expect(saved).toMatchObject({ gitAuthorizationGrantId: f.selected.id, gitAuthorizedByUserId: "A" });
    });

    it("turns missing background access into a durable human choice and resumes after consent", async () => {
      const f = await projectAuthorizationFixture();
      const input = { companyId: f.input.companyId, issueId: f.input.issueId, projectId: f.project.id,
        agentId: f.input.agentId, runId: f.input.runId };
      await db.update(issues).set({ status: "in_progress", assigneeAgentId: f.input.agentId }).where(eq(issues.id, f.input.issueId));
      await expect(ensureProjectGitAuthorization(db, input)).rejects.toMatchObject({ code: "configuration_incomplete",
        resultJson: { configurationIncomplete: { reason: "project_git_authorization_required", projectId: f.project.id } } });
      const card = await requestProjectGitAuthorization(db, input);
      expect(card).toMatchObject({ kind: "request_confirmation", status: "pending", effectiveResolverPolicy: "human_only",
        continuationPolicy: "wake_assignee_on_accept", payload: { projectGitAuthorization: { projectId: f.project.id } } });
      expect((await requestProjectGitAuthorization(db, input))?.id).toBe(card!.id);
      const interactions = issueThreadInteractionService(db);
      const issue = { id: f.input.issueId, companyId: f.input.companyId, projectId: f.project.id, goalId: null };
      await expect(interactions.create(issue, { kind: "request_confirmation", payload: { version: 1,
        prompt: "Authorize the repository", projectGitAuthorization: { version: 1, projectId: f.project.id },
        target: { type: "custom", key: "native_completion_review" },
      } }, { agentId: f.input.agentId, runId: f.input.runId })).rejects.toThrow("own human consent card");
      await expect(interactions.acceptInteraction(issue, card!.id, { selectedOptionIds: [f.selected.id] },
        { agentId: f.input.agentId, runId: f.input.runId })).rejects.toThrow();
      await expect(interactions.acceptInteraction(issue, card!.id, {}, { userId: "A" })).rejects.toThrow("Choose one");
      await expect(interactions.acceptInteraction(issue, card!.id, { selectedOptionIds: [f.selected.id] },
        { userId: "B" })).rejects.toThrow("own active");
      expect((await interactions.getById(card!.id))!.status).toBe("pending");
      await db.update(heartbeatRuns).set({ status: "failed", errorCode: "configuration_incomplete", resultJson: {
        configurationIncomplete: { reason: "project_git_authorization_required", projectId: f.project.id },
      } }).where(eq(heartbeatRuns.id, f.input.runId));
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, f.input.issueId));
      await issueRecoveryActionService(db).upsertSourceScoped({ companyId: f.input.companyId, sourceIssueId: f.input.issueId,
        kind: "configuration_validation", cause: "configuration_incomplete", fingerprint: "project-git-required",
        ownerType: "board", evidence: { latestRunId: f.input.runId }, nextAction: "Authorize GitHub" });
      const result = await interactions.acceptInteraction(issue, card!.id, { selectedOptionIds: [f.selected.id] }, { userId: "A" });
      expect(result.interaction.status).toBe("accepted");
      expect(result.continuationIssue?.id).toBe(f.input.issueId);
      expect(await f.service.requiresAuthorization(f.input.companyId, f.project.id)).toBe(false);
      await expect(ensureProjectGitAuthorization(db, input)).resolves.toBeUndefined();
    });
    it("refuses requests on another task or from a stopped run without creating consent", async () => {
      const f = await projectAuthorizationFixture();
      const input = { companyId: f.input.companyId, issueId: randomUUID(), projectId: f.project.id,
        agentId: f.input.agentId, runId: f.input.runId };
      await expect(requestProjectGitAuthorization(db, input)).rejects.toThrow("current task run");
      await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, f.input.runId));
      await expect(requestProjectGitAuthorization(db, { ...input, issueId: f.input.issueId })).rejects.toThrow("current task run");
      expect(await f.service.read(f.input.companyId, f.project.id, "A")).toMatchObject({ grantId: null });
    });

    it("checks company and human access before listing project connection choices", async () => {
      const f = await projectAuthorizationFixture();
      function app(agent = false) {
        const app = express(); app.use(express.json());
        app.use((req, _res, next) => { req.actor = agent
          ? { type: "agent", agentId: f.input.agentId, companyId: f.input.companyId }
          : { type: "board", source: "session", userId: "A", companyIds: [f.input.companyId], isInstanceAdmin: false }; next(); });
        app.use("/api", projectRoutes(db)); app.use(errorHandler); return app;
      }
      const path = `/api/companies/${f.input.companyId}/project-git-authorizations`;
      const own = await request(app()).get(path);
      expect(own.status).toBe(200); expect(own.body[0].grantId).toBe(f.selected.id);
      expect(JSON.stringify(own.body)).not.toContain("test-token");
      expect((await request(app(true)).get(path)).status).toBe(403);
      expect((await request(app()).get(`/api/companies/${randomUUID()}/project-git-authorizations`)).status).toBe(403);
    });
    it("rolls back project creation when the supplied background grant belongs to someone else", async () => {
      const f = await projectAuthorizationFixture();
      const app = express(); app.use(express.json());
      app.use((req, _res, next) => { req.actor = { type: "board", source: "session", userId: "B", companyIds: [f.input.companyId], isInstanceAdmin: true }; next(); });
      app.use("/api", projectRoutes(db)); app.use(errorHandler);
      const before = await db.select({ id: projects.id }).from(projects).where(eq(projects.companyId, f.input.companyId));
      const response = await request(app).post(`/api/companies/${f.input.companyId}/projects`)
        .send({ name: "Denied project", gitAuthorizationGrantId: f.selected.id });
      expect(response.status).toBe(403);
      expect(await db.select({ id: projects.id }).from(projects).where(eq(projects.companyId, f.input.companyId))).toEqual(before);
    });

    it.each([
      { source: "session", ignoreInstanceAdmin: false },
      { source: "board_key", ignoreInstanceAdmin: false },
      { source: "board_key", ignoreInstanceAdmin: true },
      { source: "mcp_oauth", ignoreInstanceAdmin: false },
      { source: "cloud_tenant", ignoreInstanceAdmin: false },
      { source: "local_implicit", ignoreInstanceAdmin: false },
    ] as const)("prevents stale Cloud roles from replacing consent through $source with restricted=$ignoreInstanceAdmin", async ({ source, ignoreInstanceAdmin }) => {
      const f = await projectAuthorizationFixture();
      const other = await grant(f.input, "B");
      const [savedOther] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, other.id));
      await db.update(connectionGrants).set({ providerTenant: { ...savedOther.providerTenant, github: { ...savedOther.providerTenant!.github!,
        lastAccessRefreshAt: "2020-01-01T00:00:00Z", repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: true }] } } })
        .where(eq(connectionGrants.id, other.id));
      await db.insert(toolConnectionInstalls).values({ companyId: f.input.companyId, connectionId: other.connectionId,
        targetType: "company", targetId: f.input.companyId });
      await f.service.set(f.input.companyId, f.project.id, "B", other.id);
      const card = await requestProjectGitAuthorization(db, { ...f.input, projectId: f.project.id });
      await db.update(projects).set({ visibility: "private", privacyOwnerUserId: "B" }).where(eq(projects.id, f.project.id));
      await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, f.input.issueId));
      await db.insert(instanceUserRoles).values({ userId: "A", role: "instance_admin" });
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "fixture-tenant-token");
      vi.stubEnv("PAPERCLIP_CLOUD_API_ORIGIN", "https://cloud.example.invalid");
      vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", "fixture-stack");
      vi.stubEnv("PAPERCLIP_STACK_SLUG", "fixture-stack");
      vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", JSON.stringify({ v: 1, mode: "cloud", catalogVersion: "test",
        features: { enableOwnerInstanceAdmin: true }, plugins: { autoInstall: [] } }));
      const fetch = vi.fn(async () => Response.json({ stacks: [{ stackSlug: "fixture-stack", isCurrent: true,
        role: ignoreInstanceAdmin || source === "mcp_oauth" ? "owner" : "admin" }] }));
      vi.stubGlobal("fetch", fetch);
      setCloudRuntimeConfigSnapshot({ version: 1, revision: 0, config: null });
      try {
        const authorizationActor = { type: "board" as const, source, userId: "A", companyIds: [f.input.companyId],
          ignoreInstanceAdmin, isInstanceAdmin: !ignoreInstanceAdmin && source !== "mcp_oauth" };
        const app = express(); app.use(express.json());
        app.use((req, _res, next) => { req.actor = authorizationActor; next(); });
        app.use("/api", issueRoutes(db, {} as Parameters<typeof issueRoutes>[1], {})); app.use(errorHandler);
        const path = `/api/issues/${f.input.issueId}/interactions/${card!.id}/accept`;
        expect((await request(app).post(path).send({ selectedOptionIds: [f.selected.id] })).status).toBe(403);
        expect((await issueThreadInteractionService(db).getById(card!.id))?.status).toBe("pending");
        const [saved] = await db.select().from(projects).where(eq(projects.id, f.project.id));
        expect(saved).toMatchObject({ gitAuthorizationGrantId: other.id, gitAuthorizedByUserId: "B" });
        await expect(f.service.assertRequestAllowed(f.input.companyId, f.input.issueId, f.project.id,
          { userId: "A", authorizationActor })).rejects.toThrow("private");
        await db.insert(projectAccessMembers).values({ companyId: f.input.companyId, projectId: f.project.id,
          subjectType: "user", subjectId: "A" });
        fetch.mockImplementation(async () => new Response(null, { status: 503 }));
        expect((await request(app).post(path).send({ selectedOptionIds: [f.selected.id] })).status).toBe(200);
        expect((await issueThreadInteractionService(db).getById(card!.id))?.status).toBe("accepted");
        expect((await f.service.read(f.input.companyId, f.project.id, "A")).grantId).toBe(f.selected.id);
      } finally {
        setCloudRuntimeConfigSnapshot(null);
        await db.delete(instanceUserRoles).where(eq(instanceUserRoles.userId, "A"));
        vi.unstubAllGlobals(); vi.unstubAllEnvs();
      }
    });

    it.each(["session", "board_key"] as const)("keeps task writes responsive while %s consent waits on Cloud", async source => {
      const f = await projectAuthorizationFixture();
      const card = await requestProjectGitAuthorization(db, { ...f.input, projectId: f.project.id });
      await db.update(projects).set({ visibility: "private", privacyOwnerUserId: "B" }).where(eq(projects.id, f.project.id));
      await db.insert(projectAccessMembers).values({ companyId: f.input.companyId, projectId: f.project.id,
        subjectType: "user", subjectId: "A" });
      await db.update(issues).set({ status: "in_progress", executionRunId: f.input.runId }).where(eq(issues.id, f.input.issueId));
      let release!: () => void;
      let arrived!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const requested = new Promise<void>(resolve => { arrived = resolve; });
      const paths: Array<string | undefined> = [];
      const server = createServer((req, response) => {
        paths.push(req.url);
        arrived();
        void held.then(() => { if (!response.destroyed) { response.writeHead(503); response.end(); } });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      configureCloudConsent(`http://127.0.0.1:${address.port}`);
      const writer = createDb(external ?? database.connectionString, { maxConnections: 1 });
      let settled = false;
      const approval = issueThreadInteractionService(db).acceptInteraction({ id: f.input.issueId,
        companyId: f.input.companyId, projectId: f.project.id, goalId: null }, card!.id,
        { selectedOptionIds: [f.selected.id] }, { userId: "A", authorizationActor: { type: "board", source,
          userId: "A", companyIds: [f.input.companyId], isInstanceAdmin: false } }).finally(() => { settled = true; });
      try {
        await Promise.race([requested, approval.then(() => { throw new Error("Approval finished before the dependency was held"); })]);
        expect(paths).toEqual(["/v1/tenant/portfolio"]);
        expect(settled).toBe(false);
        await expect(writer.transaction(async tx => {
          await tx.execute(sql`set local lock_timeout = '500ms'`);
          return tx.update(issues).set({ executionRunId: null, updatedAt: new Date() })
            .where(eq(issues.id, f.input.issueId)).returning({ executionRunId: issues.executionRunId });
        })).resolves.toEqual([{ executionRunId: null }]);
        expect(settled).toBe(false);
        release();
        expect((await approval).interaction.status).toBe("accepted");
        expect((await db.select().from(issues).where(eq(issues.id, f.input.issueId)))[0].executionRunId).toBeNull();
      } finally {
        release();
        await approval.catch(() => undefined);
        const closed = once(server, "close");
        server.close(); server.closeAllConnections(); await closed;
        await writer.$client.end({ timeout: 1 });
        setCloudRuntimeConfigSnapshot(null);
        vi.unstubAllEnvs();
      }
    });

    it.each(["setting", "expired", "identity"] as const)("rechecks Cloud authority at approval apply after %s changes", async change => {
      const f = await projectAuthorizationFixture();
      const card = await requestProjectGitAuthorization(db, { ...f.input, projectId: f.project.id });
      await db.update(projects).set({ visibility: "private", privacyOwnerUserId: "B" }).where(eq(projects.id, f.project.id));
      await db.insert(instanceUserRoles).values({ userId: "A", role: "instance_admin" });
      const managed = configureCloudConsent();
      const fetch = vi.fn(async () => Response.json({ stacks: [{ stackSlug: "fixture-stack", role: "owner", isCurrent: true }] }));
      vi.stubGlobal("fetch", fetch);
      let restoreClock = () => {};
      try {
        await expect(issueThreadInteractionService(db).acceptInteraction({ id: f.input.issueId, companyId: f.input.companyId,
          projectId: f.project.id, goalId: null }, card!.id, { selectedOptionIds: [f.selected.id] },
          { userId: "A", authorizationActor: { type: "board", source: "session", userId: "A", isInstanceAdmin: true } }, {
            beforeResolveInTransaction: async () => {
              if (change === "setting") managed(false);
              else if (change === "identity") vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "rotated-fixture-token");
              else {
                const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_001);
                restoreClock = () => clock.mockRestore();
              }
            },
          })).rejects.toMatchObject({ status: 403 });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect((await issueThreadInteractionService(db).getById(card!.id))?.status).toBe("pending");
        expect((await f.service.read(f.input.companyId, f.project.id, "A")).grantId).toBeNull();
      } finally {
        restoreClock();
        await db.delete(instanceUserRoles).where(eq(instanceUserRoles.userId, "A"));
        setCloudRuntimeConfigSnapshot(null);
        vi.unstubAllGlobals(); vi.unstubAllEnvs();
      }
    });

    it("preserves scoped board-key restrictions when accepting project consent", async () => {
      const f = await projectAuthorizationFixture();
      await db.insert(instanceUserRoles).values({ userId: "A", role: "instance_admin" });
      try {
        const card = await requestProjectGitAuthorization(db, { companyId: f.input.companyId, issueId: f.input.issueId,
          projectId: f.project.id, agentId: f.input.agentId, runId: f.input.runId });
        await db.update(projects).set({ visibility: "private", privacyOwnerUserId: "B" }).where(eq(projects.id, f.project.id));
        const issue = { id: f.input.issueId, companyId: f.input.companyId, projectId: f.project.id, goalId: null };
        const interactions = issueThreadInteractionService(db);
        const authorizationActor = { type: "board" as const, source: "board_key" as const, userId: "A",
          companyIds: [f.input.companyId], ignoreInstanceAdmin: true };
        await expect(interactions.acceptInteraction(issue, card!.id, { selectedOptionIds: [f.selected.id] },
          { userId: "A", authorizationActor })).rejects.toThrow();
        await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, f.input.issueId));
        const app = express(); app.use(express.json());
        app.use((req, _res, next) => { req.actor = authorizationActor; next(); });
        app.use("/api", issueRoutes(db, {} as Parameters<typeof issueRoutes>[1], {})); app.use(errorHandler);
        const response = await request(app).post(`/api/issues/${f.input.issueId}/interactions/${card!.id}/accept`)
          .send({ selectedOptionIds: [f.selected.id] });
        expect(response.status).toBe(403);
        expect((await interactions.getById(card!.id))?.status).toBe("pending");
        expect((await f.service.read(f.input.companyId, f.project.id, "A")).grantId).toBeNull();
        await db.insert(projectAccessMembers).values({ companyId: f.input.companyId, projectId: f.project.id,
          subjectType: "user", subjectId: "A" });
        expect((await interactions.acceptInteraction(issue, card!.id, { selectedOptionIds: [f.selected.id] },
          { userId: "A", authorizationActor })).interaction.status).toBe("accepted");
      } finally {
        await db.delete(instanceUserRoles).where(eq(instanceUserRoles.userId, "A"));
      }
    });

    it.each(["running", "failed", "revoked"] as const)("settles preparation after approval while the source run is %s", async timing => {
      const f = await projectAuthorizationFixture();
      await db.update(issues).set({ status: "in_progress", assigneeAgentId: f.input.agentId }).where(eq(issues.id, f.input.issueId));
      const input = { companyId: f.input.companyId, issueId: f.input.issueId, projectId: f.project.id,
        agentId: f.input.agentId, runId: f.input.runId };
      const failure = await ensureProjectGitAuthorization(db, input).catch(error => error);
      expect(failure.code).toBe("configuration_incomplete");
      const cardId = failure.resultJson.configurationIncomplete.interactionId;
      const fail = () => db.update(heartbeatRuns).set({ status: "failed", errorCode: failure.code,
        resultJson: { ...failure.resultJson, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } }).where(eq(heartbeatRuns.id, f.input.runId));
      if (timing === "failed") await fail();
      const accepted = await issueThreadInteractionService(db).acceptInteraction({ id: input.issueId, companyId: input.companyId, projectId: f.project.id, goalId: null }, cardId,
        { selectedOptionIds: [f.selected.id] }, { userId: "A" });
      expect(accepted.interaction.status).toBe("accepted");
      if (timing !== "failed") await fail();
      if (timing === "revoked") await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.input.issueId));
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.input.runId));
      await recoveryService(db, { enqueueWakeup: vi.fn() }).escalateStrandedAssignedIssue({ issue,
        previousStatus: "in_progress", latestRun: run, recoveryCause: "configuration_incomplete" });
      const [settled] = await db.select().from(issues).where(eq(issues.id, f.input.issueId));
      expect(settled.status).toBe(timing === "revoked" ? "blocked" : "in_progress");
      expect(Boolean(await issueRecoveryActionService(db).getActiveForIssue(f.input.companyId, f.input.issueId))).toBe(timing === "revoked");
    });

    it("does not treat an accepted card as proof that provider work never started", async () => {
      const f = await projectAuthorizationFixture();
      const failure = await ensureProjectGitAuthorization(db, { ...f.input, projectId: f.project.id }).catch(error => error);
      await issueThreadInteractionService(db).acceptInteraction({ id: f.input.issueId, companyId: f.input.companyId,
        projectId: f.project.id, goalId: null }, failure.resultJson.configurationIncomplete.interactionId,
        { selectedOptionIds: [f.selected.id] }, { userId: "A" });
      for (const executionRecovery of [undefined, { kind: "bootstrap", providerWorkStarted: true }]) {
        expect(await f.service.hasAcceptedPreparationAuthorization(f.input.companyId, f.input.issueId, {
          status: "failed", errorCode: failure.code, resultJson: { ...failure.resultJson, executionRecovery },
        })).toBe(false);
      }
    });

    it.each([
      { runtimeMode: "legacy", queued: true }, { runtimeMode: "native", queued: true },
      { runtimeMode: "legacy", queued: false }, { runtimeMode: "native", queued: false },
    ])("settles early $runtimeMode approval with queued=$queued", async ({ runtimeMode, queued }) => {
      const f = await projectAuthorizationFixture();
      await db.update(issues).set({ status: "in_progress", assigneeAgentId: f.input.agentId,
        executionRunId: f.input.runId }).where(eq(issues.id, f.input.issueId));
      const failure = await ensureProjectGitAuthorization(db, { ...f.input, projectId: f.project.id }).catch(error => error);
      const interactionId = failure.resultJson.configurationIncomplete.interactionId;
      await issueThreadInteractionService(db).acceptInteraction({ id: f.input.issueId, companyId: f.input.companyId, projectId: f.project.id, goalId: null },
        interactionId, { selectedOptionIds: [f.selected.id] }, { userId: "A" });
      const context = { issueId: f.input.issueId, mutation: "interaction", interactionId,
        interactionKind: "request_confirmation", interactionStatus: "accepted", wakeReason: "interaction_resolved" };
      const [wake] = queued ? await db.insert(agentWakeupRequests).values({ companyId: f.input.companyId, agentId: f.input.agentId,
        source: "automation", triggerDetail: "system", reason: "interaction_resolved", status: "deferred_issue_execution",
        requestedByActorType: "user", requestedByActorId: "A", payload: { ...context, _paperclipWakeContext: context } }).returning() : [];
      await db.update(heartbeatRuns).set({ runtimeMode, status: "failed", errorCode: failure.code, finishedAt: new Date(),
        resultJson: { ...failure.resultJson, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } }).where(eq(heartbeatRuns.id, f.input.runId));
      const escalate = vi.fn();
      const release = createReleaseIssueExecution({ issueLock: createPostgresWakeQueueAdapter(db, {
        resolveResponsibleUserId: async () => "A", getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
        resolveSessionBeforeForWakeup: async () => null,
      }), recovery: { escalateStrandedAssignedIssue: escalate, escalateStrandedRecoveryIssueInPlace: escalate } });
      const result = await release({ companyId: f.input.companyId, runId: f.input.runId, now: new Date() });
      expect(result.outcome.kind).toBe(queued ? "promoted" : "released");
      expect(escalate).not.toHaveBeenCalled();
      if (wake) {
        const [delivered] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
        expect(delivered.status).toBe("queued");
        expect(delivered.runId).toBeTruthy();
        const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, delivered.runId!));
        expect(successor.contextSnapshot).toMatchObject({ interactionId, interactionStatus: "accepted" });
      }
      expect((await db.select().from(issues).where(eq(issues.id, f.input.issueId)))[0].status).toBe("in_progress");
      expect(await issueRecoveryActionService(db).getActiveForIssue(f.input.companyId, f.input.issueId)).toBeNull();
    });

    it("loads repository visibility once per operation for a 500-source project", async () => {
      const f = await projectAuthorizationFixture();
      const repositories = Array.from({ length: 1000 }, (_, i) => ({ id: String(i + 1),
        fullName: i === 0 ? "fixture/project" : `fixture/repository-${i}`, installationId: "1", private: true }));
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.selected.id));
      await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
        repositoryCount: repositories.length, repositories } } }).where(eq(connectionGrants.id, f.selected.id));
      await db.insert(projectWorkspaces).values(repositories.slice(1, 500).map(repo => ({ companyId: f.input.companyId,
        projectId: f.project.id, name: repo.fullName, repoUrl: `https://github.com/${repo.fullName}` })));
      const select = vi.spyOn(db, "select");
      try {
        const read = await f.service.read(f.input.companyId, f.project.id, "A");
        expect(read.options.map(option => option.grantId)).toEqual([f.selected.id]);
        expect(select.mock.calls.length).toBeLessThan(20);
        select.mockClear();
        expect(await f.service.requiresAuthorization(f.input.companyId, f.project.id)).toBe(true);
        expect(select.mock.calls.length).toBeLessThan(20);
        select.mockClear();
        await db.transaction(async tx => {
          const transactionSelect = vi.spyOn(tx, "select");
          try {
            await projectGitAuthorizationService(tx as unknown as typeof db).setInTransaction(f.input.companyId, f.project.id, "A", f.selected.id);
            expect(transactionSelect.mock.calls.length).toBeLessThan(20);
          } finally { transactionSelect.mockRestore(); }
        });
        select.mockClear();
        expect(await f.service.requiresAuthorization(f.input.companyId, f.project.id)).toBe(false);
        expect(select.mock.calls.length).toBeLessThan(20);
      } finally { select.mockRestore(); }
    });

    it("does not clear an unrelated recovery action when project access is approved", async () => {
      const f = await projectAuthorizationFixture();
      await db.update(heartbeatRuns).set({ status: "failed", errorCode: "configuration_incomplete", resultJson: {
        configurationIncomplete: { reason: "project_git_authorization_required", projectId: f.project.id },
      } }).where(eq(heartbeatRuns.id, f.input.runId));
      const recovery = issueRecoveryActionService(db);
      const active = await recovery.upsertSourceScoped({ companyId: f.input.companyId, sourceIssueId: f.input.issueId,
        kind: "workspace_validation", cause: "unrelated_workspace_failure", fingerprint: "different-failure",
        ownerType: "board", evidence: { latestRunId: f.input.runId }, nextAction: "Inspect the retained workspace" });
      expect(await f.service.resolvePreparationBlock(f.input.companyId, f.input.issueId, f.project.id)).toBe(false);
      expect((await recovery.getActiveForIssue(f.input.companyId, f.input.issueId))?.id).toBe(active.id);
    });

    it("includes agent-scoped personal GitHub connections without a company install, orders healthy defaults first, and resolves background tokens", async () => {
      const input = await seed();
      const [unhealthyOld, healthyNew] = [await grant(input, "A"), await grant(input, "A")];
      await Promise.all([
        db.update(connectionGrants).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(connectionGrants.id, unhealthyOld.id)),
        db.update(connectionGrants).set({ createdAt: new Date("2026-06-01T00:00:00Z") }).where(eq(connectionGrants.id, healthyNew.id)),
        db.update(toolConnections).set({ healthStatus: "error" }).where(eq(toolConnections.id, unhealthyOld.connectionId)),
        db.update(toolConnections).set({ healthStatus: "ok" }).where(eq(toolConnections.id, healthyNew.connectionId)),
      ]);
      for (const g of [unhealthyOld, healthyNew]) {
        const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, g.id));
        await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!, lastAccessRefreshAt: "2026-06-01T00:00:00Z", repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: true }] } } }).where(eq(connectionGrants.id, g.id));
      }
      const [project] = await db.insert(projects).values({ companyId: input.companyId, name: "Agent-scoped GitHub project" }).returning();
      const [workspace] = await db.insert(projectWorkspaces).values({ companyId: input.companyId, projectId: project.id, name: "fixture/project", repoUrl: "https://github.com/fixture/project.git" }).returning();
      const service = projectGitAuthorizationService(db);
      expect((await service.options(input.companyId, "A")).map((o) => o.grantId)).toEqual([healthyNew.id, unhealthyOld.id]);
      await service.set(input.companyId, project.id, "A", healthyNew.id);
      expect(await service.resolve({ companyId: input.companyId, projectId: project.id, workspaceId: workspace.id }, { projectId: project.id })).toBe("test-token-A");
    });
    it("supports multiplayer access when another member has their own agent-scoped GitHub connection to the same private repo", async () => {
      const input = await seed();
      const [grantA, grantB] = [await grant(input, "A"), await grant(input, "B")];
      for (const [g, repos] of [[grantA, [{ id: "1", fullName: "fixture/project", installationId: "1", private: true }]], [grantB, [{ id: "1", fullName: "fixture/project", installationId: "2", private: true }, { id: "2", fullName: "fixture/extra", installationId: "2", private: true }]]] as const) {
        const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, g.id));
        await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!, lastAccessRefreshAt: "2026-06-01T00:00:00Z", repositories: [...repos] } } }).where(eq(connectionGrants.id, g.id));
      }
      const [project] = await db.insert(projects).values({ companyId: input.companyId, name: "Multiplayer project" }).returning();
      const [workspace] = await db.insert(projectWorkspaces).values({ companyId: input.companyId, projectId: project.id, name: "fixture/project", repoUrl: "https://github.com/fixture/project.git" }).returning();
      const service = projectGitAuthorizationService(db);
      await service.set(input.companyId, project.id, "A", grantA.id);
      const readB = await service.read(input.companyId, project.id, "B");
      expect(readB).toMatchObject({ grantId: grantA.id, authorizedRepositoryIds: expect.arrayContaining(["1"]) });
      expect(readB.options.map((o) => o.grantId)).toEqual([grantB.id]);
      await db.update(issues).set({ projectId: project.id, projectWorkspaceId: workspace.id }).where(eq(issues.id, input.issueId));
      await switchTo(input, "B");
      expect(await service.resolve({ companyId: input.companyId, projectId: project.id, workspaceId: workspace.id }, { projectId: project.id, runId: input.runId, agentId: input.agentId, operation: "prepare" })).toBe("test-token-B");
      await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, grantA.id));
      expect(await service.requiresAuthorization(input.companyId, project.id)).toBe(true);
      await service.set(input.companyId, project.id, "B", grantB.id);
      expect(await service.requiresAuthorization(input.companyId, project.id)).toBe(false);
      expect(await service.resolve({ companyId: input.companyId, projectId: project.id, workspaceId: workspace.id }, { projectId: project.id })).toBe("test-token-B");
    });

    it("falls back to the project grant for standard-trust foreground prepare when the same user authorized the project", async () => {
      const input = await seed();
      const grantA = await grant(input, "A");
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, grantA.id));
      await db.update(connectionGrants).set({
        providerTenant: {
          ...saved.providerTenant,
          github: {
            ...saved.providerTenant!.github!,
            lastAccessRefreshAt: "2026-06-01T00:00:00Z",
            repositories: [{ id: "1", fullName: "fixture/project", installationId: "1", private: true }],
          },
        },
      }).where(eq(connectionGrants.id, grantA.id));
      const [project] = await db.insert(projects).values({ companyId: input.companyId, name: "Fallback project" }).returning();
      const [workspace] = await db.insert(projectWorkspaces).values({
        companyId: input.companyId,
        projectId: project.id,
        name: "fixture/project",
        repoUrl: "https://github.com/fixture/project.git",
      }).returning();
      const [freshAgent] = await db.insert(agents).values({
        companyId: input.companyId,
        name: "Unbound Agent",
        role: "engineer",
      }).returning();
      const [freshRun] = await db.insert(heartbeatRuns).values({
        companyId: input.companyId,
        agentId: freshAgent.id,
        invocationSource: "assignment",
        status: "running",
        responsibleUserId: "A",
        contextSnapshot: { issueId: input.issueId },
      }).returning();
      await initializeRunIdentity(db, {
        companyId: input.companyId,
        runId: freshRun.id,
        responsibleUserId: "A",
        cause: "instruction",
      });
      const service = projectGitAuthorizationService(db);
      await service.set(input.companyId, project.id, "A", grantA.id);
      await db.update(issues).set({
        projectId: project.id,
        projectWorkspaceId: workspace.id,
        assigneeAgentId: freshAgent.id,
      }).where(eq(issues.id, input.issueId));
      await expect(service.resolve(
        { companyId: input.companyId, projectId: project.id, workspaceId: workspace.id },
        { projectId: project.id, runId: freshRun.id, agentId: freshAgent.id, operation: "prepare" },
      )).resolves.toBe("test-token-A");
      await db.update(heartbeatRuns).set({ responsibleUserId: "B" }).where(eq(heartbeatRuns.id, freshRun.id));
      await expect(service.resolve(
        { companyId: input.companyId, projectId: project.id, workspaceId: workspace.id },
        { projectId: project.id, runId: freshRun.id, agentId: freshAgent.id, operation: "prepare" },
      )).rejects.toMatchObject({ status: 403 });
    });

});
