import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDb,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { githubCredentialsFixture } from "./helpers/github-credentials-fixture.js";
import { resolveManagedGitHubIdentitySelection } from "../services/git-credentials.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_GITHUB_CREDENTIAL_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)(
  "managed GitHub identity selection for link previews and draft/archived connections",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
    let db: ReturnType<typeof createDb>;

    beforeAll(async () => {
      vi.stubEnv(
        "PAPERCLIP_AGENT_JWT_SECRET",
        "test-github-broker-signing-secret",
      );
      if (!external) {
        database = await startEmbeddedPostgresTestDatabase(
          "paperclip-github-managed-selection-",
        );
      }
      db = createDb(external ?? database!.connectionString);
    }, 30_000);

    afterAll(async () => {
      await db?.$client.end({ timeout: 1 });
      await database?.cleanup();
      vi.unstubAllEnvs();
    }, 60_000);

    const { seed, grant } = githubCredentialsFixture(() => db);

    it("ignores draft and archived GitHub connections and lets signed-in viewers use their own per-agent personal grant for link previews", async () => {
      const input = await seed();
      const selected = await grant(input, "A");
      const [activeConn] = await db
        .select()
        .from(toolConnections)
        .where(eq(toolConnections.id, selected.connectionId));
      // Scope A's active GitHub connection to specific agents only (no company-wide install).
      await db
        .delete(toolConnectionInstalls)
        .where(eq(toolConnectionInstalls.connectionId, activeConn.id));
      await db.insert(toolConnectionInstalls).values({
        companyId: input.companyId,
        connectionId: activeConn.id,
        targetType: "agent",
        targetId: input.agentId,
      });

      // Seed abandoned draft and archived GitHub connections with company-wide installs and 0 grants.
      for (const status of ["draft", "archived"] as const) {
        const staleId = randomUUID();
        await db.insert(toolConnections).values({
          id: staleId,
          companyId: input.companyId,
          applicationId: activeConn.applicationId,
          name: `GitHub (${status})`,
          uid: staleId,
          transport: "mcp_remote",
          authKind: "oauth",
          credentialPolicy: "per_user",
          status,
          enabled: false,
          config: { sourceTemplateKey: "github" },
          transportConfig: { sourceTemplateKey: "github" },
        });
        await db.insert(toolConnectionInstalls).values({
          companyId: input.companyId,
          connectionId: staleId,
          targetType: "company",
          targetId: input.companyId,
        });
      }

      // 1. Draft/archived company-installed connections must not poison viewer lookups for users without a grant.
      expect(
        await resolveManagedGitHubIdentitySelection(db, input.companyId, {
          responsibleUserId: "B",
          allowStandingDelegation: false,
          viewerPersonalLookup: true,
        }),
      ).toEqual({ configured: false });

      // 2. Signed-in viewer A with their own active personal grant uses it even when installed per-agent.
      expect(
        await resolveManagedGitHubIdentitySelection(db, input.companyId, {
          responsibleUserId: "A",
          allowStandingDelegation: false,
          viewerPersonalLookup: true,
        }),
      ).toMatchObject({ configured: true, identitySource: "personal", grant: { id: selected.id } });

      // 3. Agent runs without viewerPersonalLookup still respect the per-agent install boundary.
      expect(
        await resolveManagedGitHubIdentitySelection(db, input.companyId, {
          agentId: randomUUID(),
          responsibleUserId: "A",
        }),
      ).toEqual({ configured: false });

      // 4. Explicitly disabling A's active connection still fails closed instead of falling back.
      await db
        .update(toolConnections)
        .set({ enabled: false })
        .where(eq(toolConnections.id, activeConn.id));
      expect(
        await resolveManagedGitHubIdentitySelection(db, input.companyId, {
          responsibleUserId: "A",
          allowStandingDelegation: false,
          viewerPersonalLookup: true,
        }),
      ).toEqual({
        configured: true,
        identitySource: "personal",
        error: "The managed GitHub connection is unavailable",
      });
    });
  },
);
