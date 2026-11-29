import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  authAccounts,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  principalPermissionGrants,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  autoJoinOidcUserAsViewer,
  buildOidcAutoJoinSessionHook,
  isEmailInAllowedDomains,
  resolveOidcAutoJoinSettings,
} from "../auth/oidc-auto-join.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const OIDC_PROVIDER_ID = "oidc";

describe("resolveOidcAutoJoinSettings", () => {
  it("returns null unless both the company and at least one domain are set", () => {
    expect(resolveOidcAutoJoinSettings({})).toBeNull();
    expect(resolveOidcAutoJoinSettings({ PAPERCLIP_OIDC_AUTO_JOIN_COMPANY_ID: "company-1" })).toBeNull();
    expect(resolveOidcAutoJoinSettings({ PAPERCLIP_OIDC_AUTO_JOIN_EMAIL_DOMAINS: "example.com" })).toBeNull();
  });

  it("normalizes the domain list", () => {
    expect(resolveOidcAutoJoinSettings({
      PAPERCLIP_OIDC_AUTO_JOIN_COMPANY_ID: " company-1 ",
      PAPERCLIP_OIDC_AUTO_JOIN_EMAIL_DOMAINS: " Example.com, ,example.org ",
    })).toEqual({ companyId: "company-1", allowedEmailDomains: ["example.com", "example.org"] });
  });
});

describe("isEmailInAllowedDomains", () => {
  it("matches the exact domain case-insensitively", () => {
    expect(isEmailInAllowedDomains("Jane@Example.com", ["example.com"])).toBe(true);
    expect(isEmailInAllowedDomains("jane@evil-example.com", ["example.com"])).toBe(false);
    expect(isEmailInAllowedDomains("jane@example.com.evil.io", ["example.com"])).toBe(false);
    expect(isEmailInAllowedDomains("jane@sub.example.com", ["example.com"])).toBe(false);
    expect(isEmailInAllowedDomains("@example.com", ["example.com"])).toBe(false);
  });
});

describeEmbeddedPostgres("autoJoinOidcUserAsViewer", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-oidc-auto-join-");
    db = createDb(tempDb.connectionString);
    const [company] = await db
      .insert(companies)
      .values({ name: `OIDC ${randomUUID()}`, issuePrefix: `OI${randomUUID().slice(0, 6).toUpperCase()}` })
      .returning();
    companyId = company!.id;
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedUser(input: { email: string; emailVerified?: boolean; oidcAccount?: boolean }) {
    const userId = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name: "Jane Doe",
      email: input.email,
      emailVerified: input.emailVerified ?? true,
      createdAt: now,
      updatedAt: now,
    });
    if (input.oidcAccount ?? true) {
      await db.insert(authAccounts).values({
        id: randomUUID(),
        accountId: `sub-${userId}`,
        providerId: OIDC_PROVIDER_ID,
        userId,
        createdAt: now,
        updatedAt: now,
      });
    }
    return userId;
  }

  const settings = () => ({ companyId, allowedEmailDomains: ["example.com"] });
  const membershipOf = (userId: string) => db
    .select()
    .from(companyMemberships)
    .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, userId)))
    .then((rows) => rows[0] ?? null);

  it("adds a verified OIDC user from an allowed domain as an active viewer with viewer grants", async () => {
    const userId = await seedUser({ email: `${randomUUID()}@example.com` });

    expect(await autoJoinOidcUserAsViewer(db, settings(), userId, OIDC_PROVIDER_ID)).toBe("joined");

    expect(await membershipOf(userId)).toMatchObject({ status: "active", membershipRole: "viewer" });
    const grants = await db.select().from(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, userId));
    expect(grants.map((grant) => grant.permissionKey)).toEqual(["commentary:view"]);
    const activity = await db.select().from(activityLog).where(eq(activityLog.action, "member.auto_joined"));
    expect(activity.some((row) => (row.details as { userId?: string }).userId === userId)).toBe(true);
  });

  it("never changes an existing membership, including a removed one", async () => {
    const adminId = await seedUser({ email: `${randomUUID()}@example.com` });
    const removedId = await seedUser({ email: `${randomUUID()}@example.com` });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: adminId, status: "active", membershipRole: "admin" },
      { companyId, principalType: "user", principalId: removedId, status: "archived", membershipRole: "member" },
    ]);

    expect(await autoJoinOidcUserAsViewer(db, settings(), adminId, OIDC_PROVIDER_ID)).toBe("skipped");
    expect(await autoJoinOidcUserAsViewer(db, settings(), removedId, OIDC_PROVIDER_ID)).toBe("skipped");

    expect(await membershipOf(adminId)).toMatchObject({ status: "active", membershipRole: "admin" });
    expect(await membershipOf(removedId)).toMatchObject({ status: "archived", membershipRole: "member" });
  });

  it.each([
    ["an email outside the allowed domains", { email: "jane@example.org" }],
    ["an unverified email", { email: "unverified@example.com", emailVerified: false }],
    ["a user who never signed in with the OIDC provider", { email: "password-only@example.com", oidcAccount: false }],
  ])("skips %s", async (_label, input) => {
    const userId = await seedUser({ ...input, email: `${randomUUID()}-${input.email}` });

    expect(await autoJoinOidcUserAsViewer(db, settings(), userId, OIDC_PROVIDER_ID)).toBe("skipped");
    expect(await membershipOf(userId)).toBeNull();
  });

  it("joins on a later sign-in once the email becomes verified", async () => {
    const userId = await seedUser({ email: `${randomUUID()}@example.com`, emailVerified: false });
    const sessionHook = buildOidcAutoJoinSessionHook(db, OIDC_PROVIDER_ID, settings());

    await sessionHook({ userId });
    expect(await membershipOf(userId)).toBeNull();

    await db.update(authUsers).set({ emailVerified: true }).where(eq(authUsers.id, userId));
    await sessionHook({ userId });
    expect(await membershipOf(userId)).toMatchObject({ status: "active", membershipRole: "viewer" });
  });

  it("does not fail the sign-in when the auto-join fails", async () => {
    const userId = await seedUser({ email: `${randomUUID()}@example.com` });
    const sessionHook = buildOidcAutoJoinSessionHook(db, OIDC_PROVIDER_ID, { companyId: randomUUID(), allowedEmailDomains: ["example.com"] });

    await expect(sessionHook({ userId })).resolves.toBeUndefined();
  });
});
