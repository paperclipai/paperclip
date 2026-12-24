import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  companies,
  companySecrets,
  connectionGrants,
  createDb,
  googlePendingRevocations,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  connectManagedGmail as connectManagedGmailFixture,
  deleteManagedGoogleTestRows,
  REFRESH_TOKEN,
} from "./helpers/managed-google-connection.js";
import { createLocalEncryptedCipher } from "../secrets/local-encrypted-provider.js";
import { deleteCompany } from "../services/company-deletion.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { pluginOAuthBrokerId } from "../services/oauth-broker-plugin.js";
import { mcpCompanyDeletion } from "../services/public-mcp/company-deletion.js";
import { secretService } from "../services/secrets.js";
import { revokeGoogleAccessForRemovedInstanceDetailed } from "../services/tool-access/connections/google-pending-revocation.js";

vi.mock("../services/google-sign-in-availability.js", () => ({ paperclipGoogleSignInAvailable: () => true }));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("deleteCompany and removed-instance Google revocation overlap", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-google-delete-overlap-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
    await instanceSettingsService(db).updateExperimental({ enableGoogleWorkspaceConnector: true });
  }, 20_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteManagedGoogleTestRows(db);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedPinnedBrokerFixture() {
    const fixture = await connectManagedGmailFixture(db, "user");
    const brokerId = pluginOAuthBrokerId(`third-party.removed-${randomUUID().slice(0, 8)}`);
    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixture.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId },
      },
    }).where(eq(connectionGrants.id, fixture.grant.id));
    const refreshSecretId = fixture.grant.credentialSecretRefs.find((ref) => ref.configPath === "oauth.refresh_token")!.secretId;
    return { fixture, brokerId, refreshSecretId };
  }

  it("serializes company-scoped broker cleanup behind an in-flight deleteCompany without deadlocking on company_secrets", async () => {
    const { fixture, brokerId, refreshSecretId } = await seedPinnedBrokerFixture();

    let signalDeletionQueuedPending!: () => void;
    const deletionQueuedPending = new Promise<void>((resolve) => {
      signalDeletionQueuedPending = resolve;
    });
    let releaseDeletion!: () => void;
    const allowDeletionContinue = new Promise<void>((resolve) => {
      releaseDeletion = resolve;
    });

    // Pause `deleteCompany` immediately after `queueCompanyGoogleRevocations` has
    // inserted the uncommitted `google_pending_revocations` row and before
    // `tx.delete(companySecrets)`. Without `withAccountHomeSecretMutationLock`
    // around broker cleanup, cleanup would lock `company_secrets FOR SHARE` and
    // block in `insertFromSecret`, deadlocking (40P01) when `deleteCompany`
    // resumes and deletes `company_secrets`.
    const originalDeleteMcp = mcpCompanyDeletion.deleteCompanyData.bind(mcpCompanyDeletion);
    vi.spyOn(mcpCompanyDeletion, "deleteCompanyData").mockImplementationOnce(async (tx, companyId) => {
      signalDeletionQueuedPending();
      await allowDeletionContinue;
      return originalDeleteMcp(tx, companyId);
    });

    const deletionPromise = deleteCompany(db, fixture.company.id);
    await deletionQueuedPending;

    let cleanupFinished = false;
    const cleanupPromise = revokeGoogleAccessForRemovedInstanceDetailed(
      db,
      (secretId, expectedVersion) => secretService(db).remove(secretId, { expectedVersion }),
      { companyId: fixture.company.id, brokerIds: [brokerId] },
    ).finally(() => {
      cleanupFinished = true;
    });

    // Cleanup must wait on `withAccountHomeSecretMutationLock` rather than
    // entering a concurrent transaction that would collide with `deleteCompany`.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(cleanupFinished).toBe(false);

    releaseDeletion();
    const [deletedCompany, cleanupResult] = await Promise.all([deletionPromise, cleanupPromise]);

    expect(deletedCompany?.id).toBe(fixture.company.id);
    expect(cleanupResult).toEqual({ queued: 0, failedSecretDeletions: 0 });
    expect(await db.select().from(companies).where(eq(companies.id, fixture.company.id))).toEqual([]);
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, refreshSecretId))).toEqual([]);

    const pendingRows = await db
      .select()
      .from(googlePendingRevocations)
      .where(eq(googlePendingRevocations.companyId, fixture.company.id));
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]?.reason).toBe("company_deleted");
    expect(pendingRows[0]?.tokenMaterial?.brokerId).toBe(brokerId);
    expect(createLocalEncryptedCipher("read").decrypt(pendingRows[0]!.tokenMaterial)).toBe(REFRESH_TOKEN);
  });

  it("serializes instance-wide broker cleanup (omitted companyId) behind an in-flight deleteCompany without deadlocking", async () => {
    const { fixture, refreshSecretId } = await seedPinnedBrokerFixture();

    let signalDeletionQueuedPending!: () => void;
    const deletionQueuedPending = new Promise<void>((resolve) => {
      signalDeletionQueuedPending = resolve;
    });
    let releaseDeletion!: () => void;
    const allowDeletionContinue = new Promise<void>((resolve) => {
      releaseDeletion = resolve;
    });

    const originalDeleteMcp = mcpCompanyDeletion.deleteCompanyData.bind(mcpCompanyDeletion);
    vi.spyOn(mcpCompanyDeletion, "deleteCompanyData").mockImplementationOnce(async (tx, companyId) => {
      signalDeletionQueuedPending();
      await allowDeletionContinue;
      return originalDeleteMcp(tx, companyId);
    });

    const deletionPromise = deleteCompany(db, fixture.company.id);
    await deletionQueuedPending;

    let cleanupFinished = false;
    const cleanupPromise = revokeGoogleAccessForRemovedInstanceDetailed(
      db,
      (secretId, expectedVersion) => secretService(db).remove(secretId, { expectedVersion }),
    ).finally(() => {
      cleanupFinished = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(cleanupFinished).toBe(false);

    releaseDeletion();
    const [deletedCompany, cleanupResult] = await Promise.all([deletionPromise, cleanupPromise]);

    expect(deletedCompany?.id).toBe(fixture.company.id);
    expect(cleanupResult).toEqual({ queued: 0, failedSecretDeletions: 0 });
    expect(await db.select().from(companies).where(eq(companies.id, fixture.company.id))).toEqual([]);
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, refreshSecretId))).toEqual([]);

    const pendingRows = await db
      .select()
      .from(googlePendingRevocations)
      .where(eq(googlePendingRevocations.companyId, fixture.company.id));
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]?.reason).toBe("company_deleted");
    expect(createLocalEncryptedCipher("read").decrypt(pendingRows[0]!.tokenMaterial)).toBe(REFRESH_TOKEN);
  });

  it("completes cleanly when deleteCompany overlaps broker cleanup after the scan transaction commits and before removeSecret runs", async () => {
    const { fixture, brokerId, refreshSecretId } = await seedPinnedBrokerFixture();

    let signalRemoveEntered!: () => void;
    const removeEntered = new Promise<void>((resolve) => {
      signalRemoveEntered = resolve;
    });
    let releaseRemove!: () => void;
    const allowRemoveContinue = new Promise<void>((resolve) => {
      releaseRemove = resolve;
    });

    const cleanupPromise = revokeGoogleAccessForRemovedInstanceDetailed(
      db,
      async (secretId, expectedVersion) => {
        signalRemoveEntered();
        await allowRemoveContinue;
        return secretService(db).remove(secretId, { expectedVersion });
      },
      { companyId: fixture.company.id, brokerIds: [brokerId] },
    );

    await removeEntered;

    // `deleteCompany` runs while cleanup is between its scan transaction and `removeSecret`.
    const deletedCompany = await deleteCompany(db, fixture.company.id);
    expect(deletedCompany?.id).toBe(fixture.company.id);

    releaseRemove();
    const cleanupResult = await cleanupPromise;

    expect(cleanupResult).toEqual({ queued: 1, failedSecretDeletions: 0 });
    expect(await db.select().from(companies).where(eq(companies.id, fixture.company.id))).toEqual([]);
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, refreshSecretId))).toEqual([]);

    const pendingRows = await db
      .select()
      .from(googlePendingRevocations)
      .where(eq(googlePendingRevocations.companyId, fixture.company.id));
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]?.reason).toBe("instance_removed");
    expect(pendingRows[0]?.tokenMaterial?.brokerId).toBe(brokerId);
    expect(createLocalEncryptedCipher("read").decrypt(pendingRows[0]!.tokenMaterial)).toBe(REFRESH_TOKEN);
  });
});
