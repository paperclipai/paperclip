import { managedSandboxRequired } from "./managed-sandbox-host-floor.js";
import { assertSupportSessionMayMintCredentials, type SupportSessionActor } from "./cloud-support-session.js";
import type { ConnectionManagementContext } from "./connection-management.js";
import { githubBotCredentials } from "./chat-github-client.js";
import { toolAccessPolicyService } from "./tool-access-policy.js";
import { agents, toolCatalogEntries } from "@paperclipai/db";
import { GITHUB_BOT_TOOLS, syncGitHubBotTools } from "./chat-github-tools.js";
import { and, desc, eq, getTableColumns, sql } from "drizzle-orm";
import {
  chatEndpoints,
  chatEndpointResources,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatGitHubConfigurations,
  chatGitHubReviews,
  companyMemberships,
  instanceUserRoles,
  connectionGrants,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  defaultGitHubReviewPolicy,
  safeGitHubInstallationManagementUrl,
  updateGitHubChatConfigurationSchema,
  type GitHubChatConfiguration,
  type GitHubReviewAssessment,
  type GitHubVerificationCheck,
} from "@paperclipai/shared";
import { HttpError, badRequest, conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { toolAccessService } from "./tool-access.js";
import { logActivity } from "./activity-log.js";
import { notifyChatCompanyAuthorityChange } from "./chat-run-milestone-notifications.js";
import { githubBotRequest } from "./chat-github-client.js";
import { environmentService } from "./environments.js";
import { instanceSettingsService } from "./instance-settings.js";
import { resolveExecutionWorkspaceEnvironmentId } from "./execution-workspace-policy.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

function isGitHubNotFoundError(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  if (!error.details || typeof error.details !== "object") return false;
  return (error.details as { providerStatus?: unknown }).providerStatus === 404;
}

const reviewWithoutExtensions = {
  ...getTableColumns(chatGitHubReviews),
  assessment: sql<GitHubReviewAssessment | null>`${chatGitHubReviews.assessment} - 'extensions'`,
};

export function githubChatManagementService(db: Db, fetchImpl = fetch) {
  async function endpoint(id: string) {
    const [row] = await db
      .select()
      .from(chatEndpoints)
      .where(
        and(eq(chatEndpoints.id, id), eq(chatEndpoints.provider, "github")),
      );
    if (!row || row.status === "archived")
      throw notFound("GitHub bot not found");
    return row;
  }
  async function member(companyId: string, userId: string, executor: Db | DbTransaction = db) {
    const [row] = await executor
      .select()
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .for("share");
    if (!row || row.membershipRole === "viewer")
      throw forbidden(
        "An active company member with permission to start work is required",
      );
    return row;
  }
  async function configuration(endpointId: string, userId: string) {
    const bot = await endpoint(endpointId);
    const [saved] = await db
      .select()
      .from(chatGitHubConfigurations)
      .where(
        and(
          eq(chatGitHubConfigurations.companyId, bot.companyId),
          eq(chatGitHubConfigurations.endpointId, endpointId),
        ),
      );
    return (
      saved ?? {
        endpointId,
        companyId: bot.companyId,
        revision: 0,
        configuration: {
          version: 1,
          toolsEnabled: false,
          responsibleUserId: userId,
          memberAccess: "all_linked",
          people: [],
          defaults: defaultGitHubReviewPolicy(),
          repositories: {},
        } satisfies GitHubChatConfiguration,
      }
    );
  }
  async function saveConfiguration(
    endpointId: string,
    input: unknown,
    userId: string,
    managementContext?: ConnectionManagementContext,
  ) {
    await managementContext?.reauthorize();
    const bot = await endpoint(endpointId);
    const parsed = updateGitHubChatConfigurationSchema.parse(input);
    const config = parsed.configuration;
    for (const person of config.people) {
      if (person.kind === "guest") continue;
      await member(bot.companyId, person.userId);
      const [linked] = await db
        .select({ externalId: chatExternalPrincipals.externalId })
        .from(chatIdentityLinks)
        .innerJoin(
          chatExternalPrincipals,
          eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
        )
        .where(
          and(
            eq(chatIdentityLinks.companyId, bot.companyId),
            eq(chatIdentityLinks.endpointId, endpointId),
            eq(chatIdentityLinks.paperclipUserId, person.userId),
            eq(chatIdentityLinks.status, "linked"),
            eq(chatExternalPrincipals.externalId, person.githubUserId),
          ),
        );
      if (!linked)
        throw badRequest(
          "Each member must connect and confirm their own GitHub account before being added",
        );
    }
    const resources = await db
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, bot.companyId),
          eq(chatEndpointResources.endpointId, endpointId),
        ),
      );
    const repositoryIds = new Set(
      resources.map((resource) =>
        String(resource.metadata?.providerRepositoryId ?? ""),
      ),
    );
    if (Object.keys(config.repositories).some((id) => !repositoryIds.has(id)))
      throw badRequest(
        "Repository overrides must refer to this App installation",
      );
    await db.transaction(async (tx) => {
      const [currentEndpoint] = await tx
        .select({ allowUnlinkedPeople: chatEndpoints.allowUnlinkedPeople, sponsorUserId: chatEndpoints.sponsorUserId })
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, endpointId))
        .for("update");
      if (!currentEndpoint) throw notFound("GitHub bot not found");
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`github-config:${endpointId}`}, 0))`,
      );
      const [current] = await tx
        .select()
        .from(chatGitHubConfigurations)
        .where(eq(chatGitHubConfigurations.endpointId, endpointId))
        .for("update");
      if ((current?.revision ?? 0) !== parsed.expectedRevision)
        throw conflict("This configuration changed. Refresh before saving.");
      const actorMembership = await member(bot.companyId, userId, tx);
      const sponsorIds = new Set([
        config.responsibleUserId,
        ...config.people.flatMap((person) => person.kind === "guest" ? [person.sponsorUserId] : []),
      ]);
      if ([...sponsorIds].some((sponsorId) => sponsorId !== userId) &&
          actorMembership.membershipRole !== "owner" && actorMembership.membershipRole !== "admin") {
        const [admin] = await tx.select({ id: instanceUserRoles.id }).from(instanceUserRoles)
          .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
          .for("share");
        if (!admin) throw forbidden("Only company owners, company admins, and instance admins can select another person as a task sponsor or responsible member");
      }
      for (const sponsorId of [...sponsorIds].sort()) {
        if (sponsorId !== userId) await member(bot.companyId, sponsorId, tx);
      }
      const allowUnlinkedPeople = config.people.some((p) => p.kind === "guest");
      if ((!currentEndpoint.allowUnlinkedPeople && allowUnlinkedPeople) ||
          (allowUnlinkedPeople && currentEndpoint.sponsorUserId !== config.responsibleUserId)) {
        await notifyChatCompanyAuthorityChange(tx, { companyId: bot.companyId });
      }
      const values = {
        companyId: bot.companyId,
        endpointId,
        revision: parsed.expectedRevision + 1,
        configuration: config,
        updatedByUserId: userId,
        updatedAt: new Date(),
      };
      await tx
        .insert(chatGitHubConfigurations)
        .values(values)
        .onConflictDoUpdate({
          target: chatGitHubConfigurations.endpointId,
          set: values,
        });
      // The list controls admission; this flag enables the existing restricted
      // guest execution path only when an explicit guest is present.
      await tx
        .update(chatEndpoints)
        .set({
          allowUnlinkedPeople,
          sponsorUserId: config.responsibleUserId,
          updatedAt: new Date(),
        })
        .where(eq(chatEndpoints.id, endpointId));
      await syncGitHubBotTools(tx, bot, userId, config.toolsEnabled);
      await logActivity(tx as unknown as Db, {
        companyId: bot.companyId,
        ...(managementContext?.audit ?? { actorType: "user" as const, actorId: userId }),
        action: "chat_github.configuration_updated",
        entityType: "tool_connection",
        entityId: bot.connectionId,
        details: { endpointId, revision: values.revision },
      });
    });
    return configuration(endpointId, userId);
  }
  async function personalConnections(endpointId: string, userId: string) {
    const bot = await endpoint(endpointId);
    await member(bot.companyId, userId);
    const rows = await db
      .select({ connection: toolConnections, grant: connectionGrants })
      .from(connectionGrants)
      .innerJoin(
        toolConnections,
        and(
          eq(toolConnections.id, connectionGrants.connectionId),
          eq(toolConnections.companyId, bot.companyId),
        ),
      )
      .where(
        and(
          eq(connectionGrants.companyId, bot.companyId),
          eq(connectionGrants.kind, "user"),
          eq(connectionGrants.subjectUserId, userId),
        ),
      );
    return rows
      .filter(
        ({ connection }) =>
          connection.config.sourceTemplateKey === "github" ||
          connection.transportConfig?.sourceTemplateKey === "github",
      )
      .map(({ connection, grant }) => ({
        connectionId: connection.id,
        name: connection.name,
        status: grant.status,
        login: grant.providerTenant?.github?.login ?? null,
        enabled: connection.enabled,
      }));
  }
  async function identity(
    endpointId: string,
    connectionId: string,
    userId: string,
    requester: SupportSessionActor | null,
    confirmedGithubUserId?: string,
  ) {
    const bot = await endpoint(endpointId);
    await member(bot.companyId, userId);
    if (!bot.providerAccountId)
      throw conflict("Verify the bot App installation first");
    const verified = await toolAccessService(db).verifyPersonalGitHubIdentity(
      bot.companyId,
      connectionId,
      userId,
    );
    if (confirmedGithubUserId === undefined) return verified;
    if (confirmedGithubUserId !== verified.githubUserId)
      throw conflict(
        "The connected GitHub account changed. Check and confirm its identity again.",
      );
    await linkObservedIdentity(endpointId, userId, verified, requester);
    return verified;
  }
  async function linkObservedIdentity(endpointId: string, userId: string, verified: { githubUserId: string; login: string; avatarUrl?: string | null; grantId?: string; connectionId?: string }, requester: SupportSessionActor | null) {
    assertSupportSessionMayMintCredentials(requester);
    const bot = await endpoint(endpointId);
    await member(bot.companyId, userId);
    if (!bot.providerAccountId) throw conflict("Verify the App installation first");
    await db.transaction(async (tx) => {
      // Take the identity key before locking an existing principal row.
      // Wake-notice and retry authorization hold this key and then share-lock
      // the principal, so an upsert first would deadlock against them.
      await tx
        .insert(chatExternalPrincipals)
        .values({
          companyId: bot.companyId,
          provider: "github",
          providerAccountId: bot.providerAccountId!,
          externalId: verified.githubUserId,
          kind: "user",
          handle: verified.login,
          displayName: verified.login,
        })
        .onConflictDoNothing({
          target: [
            chatExternalPrincipals.companyId,
            chatExternalPrincipals.provider,
            chatExternalPrincipals.providerAccountId,
            chatExternalPrincipals.externalId,
          ],
        });
      const [observed] = await tx
        .select({ id: chatExternalPrincipals.id })
        .from(chatExternalPrincipals)
        .where(
          and(
            eq(chatExternalPrincipals.companyId, bot.companyId),
            eq(chatExternalPrincipals.provider, "github"),
            eq(chatExternalPrincipals.providerAccountId, bot.providerAccountId!),
            eq(chatExternalPrincipals.externalId, verified.githubUserId),
          ),
        );
      if (!observed) throw conflict("The GitHub identity changed. Try again.");
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`chat-identity:${bot.companyId}:${observed.id}`}, 0))`,
      );
      const [principal] = await tx
        .update(chatExternalPrincipals)
        .set({ handle: verified.login, updatedAt: new Date() })
        .where(eq(chatExternalPrincipals.id, observed.id))
        .returning();
      if (!principal) throw conflict("The GitHub identity changed. Try again.");
      const [prior] = await tx
        .select()
        .from(chatIdentityLinks)
        .where(
          and(
            eq(chatIdentityLinks.endpointId, endpointId),
            eq(chatIdentityLinks.principalId, principal!.id),
          ),
        )
        .for("update");
      const [membership] = await tx.select().from(companyMemberships).where(and(eq(companyMemberships.companyId, bot.companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId))).for("share");
      if (!membership || membership.status !== "active" || membership.membershipRole === "viewer") throw forbidden("An active company manager is required");
      if (prior?.status === "linked" && prior.paperclipUserId !== userId)
        throw conflict(
          "This GitHub account is already linked to another Paperclip member",
        );
      if (verified.grantId) {
      const [grant] = await tx
        .select()
        .from(connectionGrants)
        .where(
          and(
            eq(connectionGrants.companyId, bot.companyId),
            eq(connectionGrants.id, verified.grantId),
            eq(connectionGrants.status, "active"),
            eq(connectionGrants.subjectUserId, userId),
          ),
        )
        .for("update");
      if (!grant)
        throw forbidden("Your personal GitHub connection was revoked");
      }
      const values = {
        companyId: bot.companyId,
        endpointId,
        principalId: principal!.id,
        paperclipUserId: userId,
        status: "linked" as const,
        confirmedAt: new Date(),
        revokedAt: null,
        confirmationTokenHash: null,
        expiresAt: null,
        updatedAt: new Date(),
      };
      if (prior?.status !== "linked") {
        await notifyChatCompanyAuthorityChange(tx, { companyId: bot.companyId });
      }
      await tx
        .insert(chatIdentityLinks)
        .values(values)
        .onConflictDoUpdate({
          target: [chatIdentityLinks.endpointId, chatIdentityLinks.principalId],
          set: values,
        });
      await logActivity(tx as unknown as Db, {
        companyId: bot.companyId,
        actorType: "user",
        actorId: userId,
        action: "chat_github.identity_confirmed",
        entityType: "tool_connection",
        entityId: bot.connectionId,
        details: {
          endpointId,
          connectionId: verified.connectionId ?? bot.connectionId,
          githubUserId: verified.githubUserId,
        },
      });
    });
  }
  return {
    linkObservedIdentity,
    verification: async (
      endpointId: string,
      options?: { repositorySyncFailed?: boolean },
    ) => {
      const repositorySyncFailed = options?.repositorySyncFailed === true;
      const bot = await endpoint(endpointId);
      const checks: GitHubVerificationCheck[] = [];
      checks.push({
        key: "delivery",
        label: "Signed webhook delivery",
        ok: !!bot.setup.webhookVerifiedAt,
        ...(bot.setup.webhookVerifiedAt ? {} : { code: "delivery_unverified" as const }),
        detail: bot.setup.webhookVerifiedAt
          ? "GitHub delivered a signed webhook to this instance."
          : "Send or redeliver a ping from your App's webhook settings.",
      });
      const credentials = await githubBotCredentials(
        db,
        bot.companyId,
        endpointId,
      );
      const app = await githubBotRequest<{
        id?: number;
        permissions?: Record<string, string>;
        events?: string[];
      }>(fetchImpl, credentials.appJwt, "/app");
      const appOk = String(app.id) === bot.botExternalId;
      checks.push({
        key: "app",
        label: "GitHub App identity",
        ok: appOk,
        ...(appOk ? {} : { code: "app_identity_mismatch" as const }),
        detail: appOk
          ? "The vaulted credentials identify this bot's App."
          : "The vaulted credentials identify a different GitHub App.",
      });
      const installationId = credentials.credentials.installationId;
      let installation: {
        permissions?: Record<string, string>;
        suspended_at?: string | null;
        html_url?: string;
        account?: { login?: string; type?: string };
      } | null = null;
      if (installationId) {
        try {
          installation = await githubBotRequest<{
            permissions?: Record<string, string>;
            suspended_at?: string | null;
            html_url?: string;
            account?: { login?: string; type?: string };
          }>(
            fetchImpl,
            credentials.appJwt,
            `/app/installations/${installationId}`,
          );
        } catch (error) {
          // A saved installation removed on GitHub returns HTTP 404. Map that
          // missing installation to installation_missing so verification returns
          // reinstall guidance and managementUrl, while keeping auth/server/
          // transient failures separate.
          if (!isGitHubNotFoundError(error)) throw error;
          installation = null;
        }
      }
      const derivedManagementUrl =
        installationId && /^[1-9][0-9]*$/.test(installationId)
          ? installation?.account?.type === "Organization" &&
            installation.account.login &&
            /^[A-Za-z0-9-]+$/.test(installation.account.login)
            ? `https://github.com/organizations/${encodeURIComponent(installation.account.login)}/settings/installations/${installationId}`
            : `https://github.com/settings/installations/${installationId}`
          : undefined;
      const managementUrl =
        safeGitHubInstallationManagementUrl(installation?.html_url) ??
        safeGitHubInstallationManagementUrl(bot.setup.github?.managementUrl) ??
        safeGitHubInstallationManagementUrl(derivedManagementUrl);
      const permissions = installation?.permissions ?? {};
      const installationSuspended = !!installation?.suspended_at;
      const permissionsOk =
        !!installation &&
        !installationSuspended &&
        permissions.contents === "read" &&
        permissions.pull_requests === "write" &&
        permissions.checks === "write" &&
        app.events?.includes("pull_request") === true;
      checks.push({
        key: "permissions",
        label: "Review installation permissions",
        ok: permissionsOk,
        ...(permissionsOk
          ? {}
          : {
              code: !installation
                ? ("installation_missing" as const)
                : installationSuspended
                  ? ("installation_suspended" as const)
                  : ("permissions_missing" as const),
            }),
        detail: permissionsOk
          ? "Contents read, Pull requests write, Checks write, and PR events are enabled."
          : !installation
            ? "This GitHub App is not installed on an accessible account. Install the App on GitHub, then try again."
            : installationSuspended
              ? "This GitHub App installation is suspended on GitHub. Unsuspend it in the App installation settings, then try again."
              : "Set Contents to read-only and Checks to write, subscribe to pull_request, and approve the permission upgrade on GitHub.",
      });
      const allResources = await db
        .select()
        .from(chatEndpointResources)
        .where(
          and(
            eq(chatEndpointResources.companyId, bot.companyId),
            eq(chatEndpointResources.endpointId, endpointId),
            eq(chatEndpointResources.type, "repository"),
          ),
        );
      const availableResources = allResources.filter(
        (resource) => resource.availability === "available",
      );
      const resources = allResources.filter((resource) => resource.enabled);
      const inaccessible: string[] = [];
      if (permissionsOk && !repositorySyncFailed) {
        // Ask GitHub to authorize the selected repository IDs now. A cached
        // inventory alone cannot prove access after an installation is changed.
        const verifiable = resources.filter((resource) => {
          const repositoryId = String(resource.metadata?.providerRepositoryId ?? "");
          if (
            resource.availability !== "available" ||
            !/^[1-9][0-9]*$/.test(repositoryId) ||
            !Number.isSafeInteger(Number(repositoryId))
          ) {
            inaccessible.push(resource.label ?? resource.providerResourceId);
            return false;
          }
          return true;
        });
        // GitHub authorizes up to 500 explicit IDs in one scoped token request.
        // Keep these tokens inside verification; task credentials remain scoped
        // separately. Never omit repository_ids, which would request all access.
        for (let offset = 0; offset < verifiable.length; offset += 500) {
          const batch = verifiable.slice(offset, offset + 500);
          try {
            const issued = await githubBotRequest<{ token?: string }>(
              fetchImpl,
              credentials.appJwt,
              `/app/installations/${installationId}/access_tokens`,
              {
                method: "POST",
                body: {
                  repository_ids: batch.map((resource) =>
                    Number(resource.metadata!.providerRepositoryId),
                  ),
                  permissions: {
                    contents: "read",
                    metadata: "read",
                    issues: "write",
                    pull_requests: "write",
                    checks: "write",
                  },
                },
              },
            );
            if (!issued.token) throw new Error("Missing installation token");
          } catch {
            // A rejected batch is unverified; do not activate from cached access.
            inaccessible.push(
              ...batch.map((resource) => resource.label ?? resource.providerResourceId),
            );
          }
        }
      }
      const repositoriesOk =
        permissionsOk &&
        !repositorySyncFailed &&
        resources.length > 0 &&
        inaccessible.length === 0;
      const repositoriesCode = repositoriesOk
        ? undefined
        : !permissionsOk
          ? ("permissions_required" as const)
          : repositorySyncFailed
            ? ("repositories_sync_failed" as const)
            : resources.length === 0
              ? availableResources.length > 0
                ? ("no_enabled_repositories" as const)
                : ("no_installation_repositories" as const)
              : ("repositories_inaccessible" as const);
      const repositoriesDetail = repositoriesOk
        ? `GitHub confirmed review access to ${resources.length === 1 ? "1 enabled repository" : `all ${resources.length} enabled repositories`}.`
        : repositoriesCode === "permissions_required"
          ? !installation
            ? "Install the GitHub App on GitHub before verifying repository access."
            : installationSuspended
              ? "Unsuspend the GitHub App installation before verifying repository access."
              : "Approve the required GitHub App installation permissions before verifying repository access."
          : repositoriesCode === "repositories_sync_failed"
            ? "Could not refresh repositories from GitHub right now. Try again in a moment."
            : repositoriesCode === "no_enabled_repositories"
              ? `${availableResources.length} ${availableResources.length === 1 ? "repository is" : "repositories are"} synced from GitHub, but none are enabled in Paperclip. Enable at least one repository in Access settings, then try again.`
              : repositoriesCode === "no_installation_repositories"
                ? "No repositories are accessible to this GitHub App installation. Grant access to at least one repository on GitHub, then try again."
                : `GitHub could not authorize access to: ${inaccessible.join(", ")}. Restore installation access on GitHub, then try again.`;
      checks.push({
        key: "repositories",
        label: "Enabled repositories",
        ok: repositoriesOk,
        ...(repositoriesCode ? { code: repositoriesCode } : {}),
        detail: repositoriesDetail,
      });
      const [agent] = await db
        .select()
        .from(agents)
        .where(
          and(
            eq(agents.companyId, bot.companyId),
            eq(agents.id, bot.assignedAgentId),
          ),
        );
      const runtimeOk =
        !!agent &&
        ["paperclip_runner", "codex_local"].includes(agent.adapterType);
      checks.push({
        key: "runtime",
        label: "Agent runtime supports bot tools",
        ok: runtimeOk,
        ...(runtimeOk ? {} : { code: "runtime_unsupported" as const }),
        detail:
          "Use Paperclip Runner or Codex with managed MCP tools. Low-trust execution also requires a valid scoped boundary and isolated sandbox; the test task proves runtime execution.",
      });
      const [savedConfig] = await db
        .select()
        .from(chatGitHubConfigurations)
        .where(eq(chatGitHubConfigurations.endpointId, endpointId));
      if (
        agent &&
        (agent.permissions.trustPreset === "low_trust_review" ||
          savedConfig?.configuration.people.some(
            (person) => person.kind === "guest",
          ))
      ) {
        const settings = instanceSettingsService(db);
        const experimental = await settings.getExperimental();
        const environments = environmentService(db);
        const local = await environments.ensureLocalEnvironment(bot.companyId);
        const managed = managedSandboxRequired(experimental)
          ? await environments.findManagedSandboxEnvironment(bot.companyId)
          : null;
        const selected = resolveExecutionWorkspaceEnvironmentId({
          agentDefaultEnvironmentId: agent.defaultEnvironmentId,
          instanceDefaultEnvironmentId:
            (await settings.get()).defaultEnvironmentId ?? null,
          localDefaultEnvironmentId: local.id,
          managedSandboxOnly: managedSandboxRequired(experimental),
          managedSandboxEnvironmentId: managed?.id,
        });
        const environment = await environments.getById(selected.environmentId);
        const owners = environment
          ? await environments.listBoundCompanyIds(environment.id)
          : [];
        const sandboxOk =
          experimental.enableIsolatedWorkspaces &&
          environment?.driver === "sandbox" &&
          environment.status === "active" &&
          (!owners.length || owners.includes(bot.companyId));
        checks.push({
          key: "isolation",
          label: "Low-trust and guest execution",
          ok: !!sandboxOk,
          ...(sandboxOk ? {} : { code: "sandbox_required" as const }),
          detail: sandboxOk
            ? "An active sandbox environment is selected. Each task receives its own restricted trust boundary."
            : "Enable isolated workspaces and select an active sandbox environment for this agent before running low-trust or guest tasks.",
        });
      }
      const entries = await db
        .select()
        .from(toolCatalogEntries)
        .where(
          and(
            eq(toolCatalogEntries.companyId, bot.companyId),
            eq(toolCatalogEntries.connectionId, bot.connectionId),
            eq(toolCatalogEntries.status, "active"),
          ),
        );
      const optionalTools = new Set([
        "formal_review",
        "read_artifacts",
        "publish_artifact",
      ]);
      const requiredTools = GITHUB_BOT_TOOLS.filter(
        (tool) => !optionalTools.has(tool.name),
      );
      const denied: string[] = requiredTools
        .filter(
          (tool) =>
            !entries.some(
              (entry) =>
                entry.toolName === tool.name &&
                entry.name === `github_bot:${tool.name}`,
            ),
        )
        .map((tool) => tool.title);
      let toolsOk = denied.length === 0;
      for (const entry of entries) {
        const decision = await toolAccessPolicyService(db).decide({
          companyId: bot.companyId,
          actor: {
            actorType: "agent",
            actorId: bot.assignedAgentId,
            agentId: bot.assignedAgentId,
          },
          runContext: {},
          request: {
            toolName: `github-bot.${bot.id}:${entry.toolName}`,
            applicationId: credentials.connection.applicationId,
            applicationKey: "github-chat",
            connectionId: bot.connectionId,
            catalogEntryId: entry.id,
            providerType: "paperclip_github_chat",
            upstreamToolName: entry.toolName,
            riskLevel: entry.riskLevel,
            arguments: {},
            sideEffecting: entry.riskLevel !== "read",
          },
        });
        if (
          !optionalTools.has(entry.toolName) &&
          !decision.allowed &&
          decision.decision !== "require_approval"
        ) {
          toolsOk = false;
          denied.push(entry.title ?? entry.toolName);
        }
      }
      checks.push({
        key: "tools",
        label: "Assigned agent's effective GitHub tools",
        ok: toolsOk,
        ...(toolsOk ? {} : { code: "tools_missing" as const }),
        detail: toolsOk
          ? "The bot App's task-scoped tools are assigned. Each run and publication rechecks access."
          : denied.length
            ? `Repair tool policy for: ${denied.join(", ")}.`
            : "Assign the bot's GitHub tools to this agent, then verify again.",
      });
      return {
        checks,
        ready: checks.every((check) => check.ok),
        connectionReady: checks
          .filter((check) => !["runtime", "isolation"].includes(check.key))
          .every((check) => check.ok),
        ...(managementUrl ? { managementUrl } : {}),
      };
    },
    configuration,
    saveConfiguration,
    personalConnections,
    identity,
    lookupPerson: async (endpointId: string, login: string) => {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}(?:\[bot\])?$/.test(login))
        throw badRequest("Enter a GitHub username");
      const bot = await endpoint(endpointId);
      const material = await githubBotCredentials(db, bot.companyId, endpointId);
      if (
        !material.connection.enabled ||
        material.connection.status !== "active" ||
        !["active", "verifying"].includes(material.endpoint.status)
      )
        throw conflict("GitHub bot connection is not active");
      const installationId = material.credentials.installationId;
      if (!installationId || !/^[1-9][0-9]*$/.test(installationId))
        throw conflict("Verify the GitHub App installation before looking up people");
      let lookingUpPerson = false;
      try {
        const issued = await githubBotRequest<{ token?: string }>(
          fetchImpl,
          material.appJwt,
          `/app/installations/${installationId}/access_tokens`,
          { method: "POST", body: { permissions: { metadata: "read" } } },
        );
        if (!issued.token)
          throw unprocessable("GitHub did not issue an installation token. Reconnect the bot and try again.");
        lookingUpPerson = true;
        const user = await githubBotRequest<{
          id?: number;
          login?: string;
          type?: string;
        }>(fetchImpl, issued.token, `/users/${encodeURIComponent(login)}`);
        if (
          !Number.isSafeInteger(user.id) ||
          !user.id ||
          !["User", "Bot"].includes(user.type ?? "") ||
          !user.login
        )
          throw badRequest("Choose a GitHub person or bot account");
        return { githubUserId: String(user.id), login: user.login };
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        const details = error.details as { code?: string; providerStatus?: number } | undefined;
        if (details?.code === "github_bot_rate_limited")
          throw unprocessable("GitHub's rate limit was reached. Wait and try the lookup again.", details);
        if (details?.providerStatus === 404 && lookingUpPerson)
          throw badRequest("GitHub could not find this account. Check the username and the bot's access to the account.", details);
        if (details?.providerStatus === 401 || details?.providerStatus === 404)
          throw unprocessable("GitHub could not authenticate this bot installation. Reconnect the bot and try again.", details);
        if (details?.providerStatus === 403)
          throw unprocessable("GitHub denied this bot installation access. Check its installation on GitHub and try again.", details);
        throw error;
      }
    },
    review: async (endpointId: string, reviewId: string) => {
      const bot = await endpoint(endpointId);
      const [review] = await db.select(reviewWithoutExtensions).from(chatGitHubReviews).where(and(
        eq(chatGitHubReviews.companyId, bot.companyId),
        eq(chatGitHubReviews.endpointId, endpointId),
        eq(chatGitHubReviews.id, reviewId),
      ));
      if (!review) throw notFound("This review was not found in this connection");
      return review;
    },
    reviews: async (endpointId: string) => {
      const bot = await endpoint(endpointId);
      return db
        .select(reviewWithoutExtensions)
        .from(chatGitHubReviews)
        .where(
          and(
            eq(chatGitHubReviews.companyId, bot.companyId),
            eq(chatGitHubReviews.endpointId, endpointId),
          ),
        )
        .orderBy(desc(chatGitHubReviews.createdAt))
        .limit(100);
    },
  };
}
