import { lockConnectionAddress } from "../../connection-credential-destination.js";
import type { ToolAccessMutationDb } from "../types.js";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { connectionGrants, toolConnections } from "@paperclipai/db";
import { RAILWAY_SSH_SECRET_PATH } from "../../railway-ssh.js";
import { isRailwayConnection } from "../../railway.js";

export function createOrganizationGrantStore(db: Db) {
  async function ensureDefaultOrganizationGrant(
    connection: typeof toolConnections.$inferSelect,
    dbClient: ToolAccessMutationDb & Pick<Db, "transaction"> = db,
    onMutation?: (mutation: {
      previous: typeof connectionGrants.$inferSelect | null;
      current: typeof connectionGrants.$inferSelect;
    }) => void,
    /**
     * Scope provenance from the authorization that just completed, for the callers that have
     * one. The default organization grant is created before OAuth has issued any credentials,
     * so without this the grants API reads back a shared identity whose scope has no source
     * and no over-grant warning — while the connection record carries both.
     *
     * Scope provenance includes its consent timestamp. The shared grant takes its credential lifecycle from the
     * connection, and writing `accessTokenExpiresAt` here would make an expired connection
     * look fresh to the refresh-due check and skip the reconnect prompt.
     */
    oauthProvenance?: {
      scopes: string[];
      scopeSource: "provider" | "requested_fallback";
      unrequestedScopes: string[];
      requestedScopes: string[];
    },
  ) {
    const providerTenantWithOauth = (
      current: (typeof connectionGrants.$inferSelect)["providerTenant"],
    ) =>
      oauthProvenance
        ? {
            ...(current ?? {}),
            oauth: {
              ...(current?.oauth ?? {}),
              scopes: oauthProvenance.scopes,
              scopeSource: oauthProvenance.scopeSource,
              unrequestedScopes: oauthProvenance.unrequestedScopes,
              requestedScopes: oauthProvenance.requestedScopes,
              consentedAt: new Date().toISOString(),
            },
          }
        : current;
    return dbClient.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(connectionGrants)
        .where(
          and(
            eq(connectionGrants.companyId, connection.companyId),
            eq(connectionGrants.connectionId, connection.id),
            eq(connectionGrants.kind, "organization"),
            eq(connectionGrants.isDefault, true),
          ),
        )
        .limit(1)
        .for("update");
      // These references came from the connection as the caller last read it.
      await lockConnectionAddress(tx, connection);
      if (existing) {
        // OAuth connections create their organization grant before the browser
        // callback has issued any credentials. Reconnects can rotate those
        // credentials later as well. Keep the execution grant synchronized with
        // the connection so the gateway projects the current secrets instead of
        // sending an unauthenticated request after an apparently successful
        // setup. Reconnecting is also the explicit recovery path for a revoked
        // shared identity, so it is correct to reactivate that default grant here.
        const [updated] = await tx
          .update(connectionGrants)
          .set({
            credentialSecretRefs: isRailwayConnection(connection)
              ? [...connection.credentialSecretRefs, ...existing.credentialSecretRefs.filter((ref) => ref.configPath === RAILWAY_SSH_SECRET_PATH && !connection.credentialSecretRefs.some((candidate) => candidate.configPath === ref.configPath))]
              : connection.credentialSecretRefs,
            ...(oauthProvenance
              ? { providerTenant: providerTenantWithOauth(existing.providerTenant) }
              : {}),
            status: "active",
            revokedAt: null,
            revokedByAgentId: null,
            revokedByUserId: null,
            updatedAt: new Date(),
          })
          .where(eq(connectionGrants.id, existing.id))
          .returning();
        if (!updated)
          throw new Error("Failed to update default connection grant");
        onMutation?.({ previous: existing, current: updated });
        return updated;
      }
      const [created] = await tx
        .insert(connectionGrants)
        .values({
          companyId: connection.companyId,
          connectionId: connection.id,
          kind: "organization",
          credentialSecretRefs: connection.credentialSecretRefs,
          ...(oauthProvenance
            ? { providerTenant: providerTenantWithOauth(null) }
            : {}),
          status: "active",
          isDefault: true,
        })
        .returning();
      if (!created) throw new Error("Failed to create default connection grant");
      onMutation?.({ previous: null, current: created });
      return created;
    });
  }
  return ensureDefaultOrganizationGrant;
}
