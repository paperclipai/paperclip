import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authAccounts, authUsers, companyMemberships } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { accessService } from "../services/access.js";
import { logActivity, publishActivity, type ActivityPublication } from "../services/activity-log.js";
import { grantsForHumanRole } from "../services/company-member-roles.js";

const AUTO_JOIN_ROLE = "viewer";

export type OidcAutoJoinSettings = {
  companyId: string;
  allowedEmailDomains: string[];
};

export function resolveOidcAutoJoinSettings(
  env: NodeJS.ProcessEnv = process.env,
): OidcAutoJoinSettings | null {
  const companyId = env.PAPERCLIP_OIDC_AUTO_JOIN_COMPANY_ID?.trim();
  const allowedEmailDomains = (env.PAPERCLIP_OIDC_AUTO_JOIN_EMAIL_DOMAINS ?? "")
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter((domain) => domain.length > 0);
  if (!companyId || allowedEmailDomains.length === 0) return null;
  return { companyId, allowedEmailDomains };
}

export function isEmailInAllowedDomains(email: string, allowedEmailDomains: string[]): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  const atIndex = normalizedEmail.lastIndexOf("@");
  if (atIndex < 1) return false;
  return allowedEmailDomains.includes(normalizedEmail.slice(atIndex + 1));
}

async function hasOidcAccount(db: Db, userId: string, oidcProviderId: string): Promise<boolean> {
  const rows = await db
    .select({ id: authAccounts.id })
    .from(authAccounts)
    .where(and(eq(authAccounts.userId, userId), eq(authAccounts.providerId, oidcProviderId)))
    .limit(1);
  return rows.length > 0;
}

// Insert-only: any existing membership row, including a removed member's, is left unchanged.
export async function autoJoinOidcUserAsViewer(
  db: Db,
  settings: OidcAutoJoinSettings,
  userId: string,
  oidcProviderId: string,
): Promise<"joined" | "skipped"> {
  const [user] = await db
    .select({ email: authUsers.email, emailVerified: authUsers.emailVerified })
    .from(authUsers)
    .where(eq(authUsers.id, userId));
  if (!user?.emailVerified || !isEmailInAllowedDomains(user.email, settings.allowedEmailDomains)) {
    return "skipped";
  }
  if (!(await hasOidcAccount(db, userId, oidcProviderId))) return "skipped";

  const publications: ActivityPublication[] = [];
  const membership = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(companyMemberships)
      .values({
        companyId: settings.companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: AUTO_JOIN_ROLE,
      })
      .onConflictDoNothing()
      .returning();
    if (!inserted) return null;
    await accessService(tx as unknown as Db).setPrincipalGrants(
      settings.companyId,
      "user",
      userId,
      grantsForHumanRole(AUTO_JOIN_ROLE),
      null,
    );
    await logActivity(tx as unknown as Db, {
      companyId: settings.companyId,
      actorType: "system",
      actorId: "oidc-auto-join",
      action: "member.auto_joined",
      entityType: "company_membership",
      entityId: inserted.id,
      details: { userId, membershipRole: AUTO_JOIN_ROLE, source: "oidc_sign_in" },
    }, publications);
    return inserted;
  });
  if (!membership) return "skipped";
  for (const publication of publications) publishActivity(publication);

  logger.info({ companyId: settings.companyId, userId }, "OIDC sign-in auto-joined user as viewer");
  return "joined";
}

// Runs on every new session, so a sign-in that could not join gets another chance on the next one.
export function buildOidcAutoJoinSessionHook(db: Db, oidcProviderId: string, settings: OidcAutoJoinSettings) {
  return async (session: { userId: string }) => {
    try {
      await autoJoinOidcUserAsViewer(db, settings, session.userId, oidcProviderId);
    } catch (error) {
      logger.error({ err: error, userId: session.userId }, "OIDC auto-join failed");
    }
  };
}
