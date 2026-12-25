import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  authUsers,
  companies,
  companySkillRepositorySnapshots,
  companySkills,
  folders,
  companyMemberships,
  createDb,
  instanceUserRoles,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cloudActorHeaderSourceFromHeaders, humanizeCloudStackSlug, resolveCloudTenantActor } from "../middleware/auth.js";
import {
  clearCloudStandbyCompanyMayBeUnclaimed,
  cloudStandbyCompanyMayBeUnclaimed,
  cloudStandbyCompanySeed,
  hasOnlyCloudStandbyCompany,
  recoverCloudStandbyCompanyEligibility,
  seedCloudStandbyCompany,
} from "../services/cloud-standby-company.js";
import { deriveIssuePrefixBase } from "../services/issue-prefix.js";
import { reconcileBuiltInAgentsOnStartup } from "../services/built-in-agents.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_CLOUD_PROVISIONING_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres tenant provisioning tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const SERVER_TOKEN = "test-server-token";

function tenantHeaders(input: { stackId: string; userId: string; companyName?: string }) {
  const headers: Record<string, string> = {
    "x-paperclip-cloud-tenant-token": SERVER_TOKEN,
    "x-paperclip-cloud-user-id": input.userId,
    "x-paperclip-cloud-user-email": `${input.userId}@example.com`,
    "x-paperclip-cloud-stack-id": input.stackId,
    "x-paperclip-cloud-stack-role": "owner",
  };
  if (input.companyName) headers["x-paperclip-cloud-paperclip-company-name"] = input.companyName;
  return cloudActorHeaderSourceFromHeaders(headers);
}

/**
 * The prefix a pre-name-derivation build wrote. Pinned here on purpose: the
 * repair detects legacy rows by this exact value, so it must keep matching
 * what those builds produced.
 */
function legacyProvisionedPrefix(stackId: string) {
  return `PC${createHash("sha256").update(stackId).digest("hex").slice(0, 4).toUpperCase()}`;
}

function legacyProvisionedDescription(stackId: string) {
  return `Provisioned by Paperclip Cloud for stack ${stackId}.`;
}

describeEmbeddedPostgres("cloud tenant company provisioning", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tenant-provisioning-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 20_000);

  beforeEach(() => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = SERVER_TOKEN;
  });

  afterEach(async () => {
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(issues);
    await db.delete(companySkills);
    await db.delete(folders);
    await db.delete(companies);
    await db.delete(instanceUserRoles);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function readCompany(companyId: string) {
    return db
      .select({
        name: companies.name,
        issuePrefix: companies.issuePrefix,
        description: companies.description,
      })
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0] ?? null);
  }

  async function readIdentifiers(companyId: string) {
    const issueRows = await db
      .select({ identifier: issues.identifier })
      .from(issues)
      .where(eq(issues.companyId, companyId));
    return {
      issues: issueRows.map((row) => row.identifier).sort(),
    };
  }

  describe("warm standby", () => {
    async function readSkillIds(companyId: string) {
      return db
        .select({ id: companySkills.id })
        .from(companySkills)
        .where(eq(companySkills.companyId, companyId))
        .then((rows) => rows.map((row) => row.id).sort());
    }

    it("creates its company with skills before the claim, and the claim only names it", async () => {
      const stackId = "stack-standby-1";
      const seed = cloudStandbyCompanySeed(stackId);
      await expect(seedCloudStandbyCompany(db, stackId)).resolves.toBe(true);
      const seededSkills = await readSkillIds(seed.id);
      expect(seededSkills.length).toBeGreaterThan(0);
      await expect(hasOnlyCloudStandbyCompany(db, stackId)).resolves.toBe(true);

      const claimedAt = Date.now();
      const actor = await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId, userId: "user-standby-1", companyName: "Acme Robotics" }),
      );

      expect(actor!.companyIds).toEqual([seed.id]);
      await expect(readCompany(seed.id)).resolves.toEqual({
        name: "Acme Robotics",
        issuePrefix: "ACM",
        description: null,
      });
      const [company] = await db.select({ createdAt: companies.createdAt }).from(companies).where(eq(companies.id, seed.id));
      expect(company!.createdAt.getTime()).toBeGreaterThanOrEqual(claimedAt - 1_000);
      // The claim reuses the published skills rather than publishing again.
      await expect(readSkillIds(seed.id)).resolves.toEqual(seededSkills);
      // The claim writes no repair activity for a company the user never saw.
      await expect(db.select().from(activityLog).where(eq(activityLog.companyId, seed.id))).resolves.toEqual([]);
      await expect(hasOnlyCloudStandbyCompany(db, stackId)).resolves.toBe(false);
      // Later tenant syncs in this process skip the adoption write.
      expect(cloudStandbyCompanyMayBeUnclaimed()).toBe(false);
    });

    it("names the company after a restart between the claim and the owner's first request", async () => {
      const stackId = "stack-standby-restart";
      const seed = cloudStandbyCompanySeed(stackId);
      const env = { PAPERCLIP_CLOUD_STACK_ID: stackId, PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: SERVER_TOKEN };
      await seedCloudStandbyCompany(db, stackId);
      // A new process restores the saved identity and never enters standby.
      clearCloudStandbyCompanyMayBeUnclaimed();
      await expect(recoverCloudStandbyCompanyEligibility(db, env)).resolves.toBe(true);

      // No company-name header: the humanized stack name, not the UUID.
      await resolveCloudTenantActor(db, tenantHeaders({ stackId, userId: "user-standby-restart" }));
      const name = humanizeCloudStackSlug(stackId);
      await expect(readCompany(seed.id)).resolves.toEqual({
        name,
        issuePrefix: deriveIssuePrefixBase(name),
        description: null,
      });
    });

    it("recovers no eligibility for a claimed company or an ordinary instance", async () => {
      const stackId = "stack-standby-recover";
      const env = { PAPERCLIP_CLOUD_STACK_ID: stackId, PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: SERVER_TOKEN };
      await seedCloudStandbyCompany(db, stackId);
      clearCloudStandbyCompanyMayBeUnclaimed();
      await expect(recoverCloudStandbyCompanyEligibility(db, { PAPERCLIP_CLOUD_STACK_ID: stackId })).resolves.toBe(false);

      await db.update(companies).set({ name: "Already Named" }).where(eq(companies.id, cloudStandbyCompanySeed(stackId).id));
      await expect(recoverCloudStandbyCompanyEligibility(db, env)).resolves.toBe(false);
      expect(cloudStandbyCompanyMayBeUnclaimed()).toBe(false);
    });

    async function markBundledSkillStale(companyId: string) {
      const [skill] = await db
        .select({ id: companySkills.id })
        .from(companySkills)
        .where(and(eq(companySkills.companyId, companyId), sql`${companySkills.metadata}->>'sourceKind' = 'paperclip_bundled'`))
        .limit(1);
      await db.update(companySkills)
        .set({ metadata: sql`${companySkills.metadata} || '{"snapshotHash":"stale"}'::jsonb` })
        .where(eq(companySkills.id, skill!.id));
      return skill!.id;
    }

    async function readSnapshotHash(skillId: string) {
      const [row] = await db.select({ metadata: companySkills.metadata }).from(companySkills).where(eq(companySkills.id, skillId));
      return (row!.metadata as Record<string, unknown> | null)?.snapshotHash;
    }

    async function countPackageSnapshots(companyId: string) {
      return db.select({ id: companySkillRepositorySnapshots.id })
        .from(companySkillRepositorySnapshots)
        .where(eq(companySkillRepositorySnapshots.companyId, companyId))
        .then((rows) => rows.length);
    }

    it("refreshes changed bundled skills on a later standby boot without the package store", async () => {
      const stackId = "stack-standby-refresh";
      const seed = cloudStandbyCompanySeed(stackId);
      await seedCloudStandbyCompany(db, stackId);
      const snapshotsBefore = await countPackageSnapshots(seed.id);
      const staleSkillId = await markBundledSkillStale(seed.id);

      // A later boot on a release whose bundled skills changed.
      await expect(seedCloudStandbyCompany(db, stackId)).resolves.toBe(false);
      expect(await readSnapshotHash(staleSkillId)).not.toBe("stale");
      // New versions are inline; uploads wait for the workers after the claim.
      await expect(countPackageSnapshots(seed.id)).resolves.toBe(snapshotsBefore);
      await expect(hasOnlyCloudStandbyCompany(db, stackId)).resolves.toBe(true);
    });

    it("lets startup reconciliation skip the standby company, which would otherwise use the package store", async () => {
      const stackId = "stack-standby-reconcile";
      const seed = cloudStandbyCompanySeed(stackId);
      await seedCloudStandbyCompany(db, stackId);
      const snapshotsBefore = await countPackageSnapshots(seed.id);
      const staleSkillId = await markBundledSkillStale(seed.id);
      // Reconciliation builds services that, in Cloud mode, need the runtime
      // configuration this file does not initialize; it does not use Cloud mode.
      delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;

      await reconcileBuiltInAgentsOnStartup(db, { skipCompany: (companyId) => companyId === seed.id });
      expect(await readSnapshotHash(staleSkillId)).toBe("stale");

      // Control: the ordinary refresh path writes through the package store.
      await reconcileBuiltInAgentsOnStartup(db);
      expect(await readSnapshotHash(staleSkillId)).not.toBe("stale");
      expect(await countPackageSnapshots(seed.id)).toBeGreaterThan(snapshotsBefore);
    });

    it("seeds once, and leaves a company the claim created first alone", async () => {
      const stackId = "stack-standby-2";
      const seed = cloudStandbyCompanySeed(stackId);
      await resolveCloudTenantActor(db, tenantHeaders({ stackId, userId: "user-standby-2", companyName: "Borealis Labs" }));

      await expect(seedCloudStandbyCompany(db, stackId)).resolves.toBe(false);
      await expect(readCompany(seed.id)).resolves.toEqual({ name: "Borealis Labs", issuePrefix: "BOR", description: null });
    });

    it("does not adopt a second time when the claim repeats", async () => {
      const stackId = "stack-standby-3";
      const seed = cloudStandbyCompanySeed(stackId);
      await seedCloudStandbyCompany(db, stackId);
      await resolveCloudTenantActor(db, tenantHeaders({ stackId, userId: "user-standby-3", companyName: "Cobalt Works" }));
      await db.update(companies).set({ name: "Cobalt Renamed" }).where(eq(companies.id, seed.id));

      await resolveCloudTenantActor(db, tenantHeaders({ stackId, userId: "user-standby-3b", companyName: "Cobalt Works" }));
      await expect(readCompany(seed.id)).resolves.toMatchObject({ name: "Cobalt Renamed", issuePrefix: "COB" });
    });
  });

  describe("claim time", () => {
    it("derives the issue prefix from the company name and writes no placeholder description", async () => {
      const actor = await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId: "stack-claim-1", userId: "user-claim-1", companyName: "Acme Robotics" }),
      );

      const companyId = actor!.companyIds![0]!;
      await expect(readCompany(companyId)).resolves.toEqual({
        name: "Acme Robotics",
        issuePrefix: "ACM",
        description: null,
      });
    });

    it("derives the prefix from the humanized stack slug when no company name header is sent", async () => {
      const actor = await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId: "paperclip-stack-borealis", userId: "user-claim-2" }),
      );

      const companyId = actor!.companyIds![0]!;
      await expect(readCompany(companyId)).resolves.toMatchObject({
        name: "Borealis",
        issuePrefix: "BOR",
        description: null,
      });
    });

    it("suffixes the derived prefix when another company already holds it", async () => {
      await db.insert(companies).values({ name: "Acme Holdings", issuePrefix: "ACM" });

      const actor = await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId: "stack-claim-3", userId: "user-claim-3", companyName: "Acme Robotics" }),
      );

      const companyId = actor!.companyIds![0]!;
      await expect(readCompany(companyId)).resolves.toMatchObject({
        name: "Acme Robotics",
        issuePrefix: "ACMA",
      });
    });
  });

  describe("legacy provisioning repair", () => {
    /**
     * Claims the company through the normal path, then rewrites it into the
     * shape a pre-name-derivation build left behind.
     */
    async function seedLegacyCompany(input: {
      stackId: string;
      claimUserId: string;
      companyName: string;
      issuePrefix?: string;
      description?: string | null;
    }) {
      const actor = await resolveCloudTenantActor(
        db,
        tenantHeaders({
          stackId: input.stackId,
          userId: input.claimUserId,
          companyName: input.companyName,
        }),
      );
      const companyId = actor!.companyIds![0]!;
      const issuePrefix = input.issuePrefix ?? legacyProvisionedPrefix(input.stackId);
      await db
        .update(companies)
        .set({
          issuePrefix,
          description: input.description === undefined
            ? legacyProvisionedDescription(input.stackId)
            : input.description,
        })
        .where(eq(companies.id, companyId));
      await db.insert(issues).values([
        { companyId, title: "First", issueNumber: 1, identifier: `${issuePrefix}-1` },
        { companyId, title: "Second", issueNumber: 20, identifier: `${issuePrefix}-20` },
      ]);
      return { companyId, issuePrefix };
    }

    it("re-derives the prefix, clears the placeholder, and re-keys issue identifiers", async () => {
      const stackId = "stack-repair-1";
      const { companyId, issuePrefix: legacyPrefix } = await seedLegacyCompany({
        stackId,
        claimUserId: "user-repair-seed-1",
        companyName: "Acme Robotics",
      });

      await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId, userId: "user-repair-1", companyName: "Acme Robotics" }),
      );

      await expect(readCompany(companyId)).resolves.toEqual({
        name: "Acme Robotics",
        issuePrefix: "ACM",
        description: null,
      });
      await expect(readIdentifiers(companyId)).resolves.toEqual({
        issues: ["ACM-1", "ACM-20"],
      });

      const logged = await db
        .select({ details: activityLog.details })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.action, "company.updated"),
        ));
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({
        details: {
          source: "cloud_tenant_auth",
          reason: "legacy_provision_defaults_repair",
          previousIssuePrefix: legacyPrefix,
          issuePrefix: "ACM",
          descriptionCleared: true,
          issuesRekeyed: 2,
        },
      });
    });

    it("is a no-op on a second pass", async () => {
      const stackId = "stack-repair-2";
      const { companyId } = await seedLegacyCompany({
        stackId,
        claimUserId: "user-repair-seed-2",
        companyName: "Acme Robotics",
      });

      await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId, userId: "user-repair-2a", companyName: "Acme Robotics" }),
      );
      const afterFirstPass = await readCompany(companyId);

      await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId, userId: "user-repair-2b", companyName: "Acme Robotics" }),
      );

      await expect(readCompany(companyId)).resolves.toEqual(afterFirstPass);
      await expect(readIdentifiers(companyId)).resolves.toEqual({
        issues: ["ACM-1", "ACM-20"],
      });
      // The repair logged once, on the pass that actually changed the row.
      const logged = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.action, "company.updated"),
        ));
      expect(logged).toHaveLength(1);
    });

    it("clears only the placeholder description when the prefix is not the legacy hash", async () => {
      const stackId = "stack-repair-3";
      const { companyId } = await seedLegacyCompany({
        stackId,
        claimUserId: "user-repair-seed-3",
        companyName: "Acme Robotics",
        // A prefix the operator already re-derived or chose.
        issuePrefix: "ZEN",
      });

      await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId, userId: "user-repair-3", companyName: "Acme Robotics" }),
      );

      await expect(readCompany(companyId)).resolves.toEqual({
        name: "Acme Robotics",
        issuePrefix: "ZEN",
        description: null,
      });
      // Nothing was re-keyed, so the identifiers keep the prefix they had.
      await expect(readIdentifiers(companyId)).resolves.toEqual({
        issues: ["ZEN-1", "ZEN-20"],
      });
      const logged = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(eq(activityLog.companyId, companyId));
      expect(logged).toHaveLength(0);
    });

    it("leaves an operator-written description alone while it re-derives the prefix", async () => {
      const stackId = "stack-repair-4";
      const { companyId } = await seedLegacyCompany({
        stackId,
        claimUserId: "user-repair-seed-4",
        companyName: "Acme Robotics",
        description: "We build robots.",
      });

      await resolveCloudTenantActor(
        db,
        tenantHeaders({ stackId, userId: "user-repair-4", companyName: "Acme Robotics" }),
      );

      await expect(readCompany(companyId)).resolves.toEqual({
        name: "Acme Robotics",
        issuePrefix: "ACM",
        description: "We build robots.",
      });
    });
  });
});
