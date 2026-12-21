import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import {
  chatEndpoints,
  connectionGrants,
  pluginCompanySettings,
  pluginConfig,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { readPhotonRetainedConsumer } from "./chat-channels/imessage-photon/external-runtime.js";
import { readSlackFormRetainedConsumer } from "./chat-channels/slack/cloud-consumer.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  managedPluginEnabledCompanies,
} from "./managed-plugin-worker-env.js";
import {
  PaperclipCloudConnectorError,
  type PaperclipCloudConnector,
  type SealedConnectorEvents,
} from "./paperclip-cloud-connector.js";
import type { WebhookBrokerIdentity } from "./webhook-broker-identity.js";
import { logger } from "../middleware/logger.js";

export type LeasedEvent = SealedConnectorEvents["events"][number];

export type EventBrokerConnector = Pick<
  PaperclipCloudConnector,
  "leaseEvents" | "acknowledgeEvents" | "acknowledgeEventsWithReceipts" | "eventWakeVersion" | "instanceIdentity"
> & {
  ensureIdentity?: () => Promise<WebhookBrokerIdentity | null>;
};

export type GitHubBinding = {
  id: string;
  companyId: string;
  connectionId: string;
  grantId: string;
  subject: string;
  installationId: string;
  providerTenant: NonNullable<typeof connectionGrants.$inferSelect.providerTenant>;
};

export type CompanyScopeFilter =
  | { mode: "all" }
  | { mode: "only"; companyIds: ReadonlySet<string> }
  | { mode: "exclude"; companyIds: ReadonlySet<string> };

export type DrainTarget = {
  key: string;
  connector: EventBrokerConnector;
  scope: CompanyScopeFilter;
  isPrimary: boolean;
  pluginId?: string;
};

export type DrainRetryState = {
  failures: number;
  backoffUntil: number;
  nextPollAt: number;
  emptyPolls: number;
};

export type DrainConsumerSnapshot = {
  allBindings: GitHubBinding[];
  allGithubBots: Array<typeof chatEndpoints.$inferSelect>;
  allSlackBots: Array<typeof chatEndpoints.$inferSelect>;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function boundedString(value: unknown, maximum: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= maximum ? value : null;
}

function identifier(value: unknown): string | null {
  return typeof value === "string" && /^[1-9][0-9]{0,30}$/.test(value) ? value : null;
}

function isoDate(value: unknown): string | null {
  const candidate = boundedString(value, 100);
  if (!candidate || Number.isNaN(Date.parse(candidate))) return null;
  return new Date(candidate).toISOString();
}

function commitSha(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{40,64}$/i.test(value) ? value.toLowerCase() : null;
}

function githubUrl(value: unknown): string | null {
  const candidate = boundedString(value, 2_000);
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" && url.hostname.toLowerCase() === "github.com" ? url.toString() : null;
  } catch {
    return null;
  }
}

function compact(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null && value !== undefined));
}

/**
 * Treat the sealed Cloud batch as an untrusted boundary. Cloud already normalizes
 * GitHub payloads, but the instance independently allowlists and bounds the small
 * reconciliation record that it persists and processes.
 */
export function normalizeLeasedPayload(event: LeasedEvent): Record<string, unknown> {
  const payload = asRecord(event.payload);
  const base = {
    event: boundedString(payload.event, 100),
    action: boundedString(payload.action, 100),
    installationId: identifier(payload.installationId),
    repositoryId: identifier(payload.repositoryId),
    repository: boundedString(payload.repository, 300),
    senderId: identifier(payload.senderId),
    senderLogin: boundedString(payload.senderLogin, 100),
  };
  if (event.event === "pull_request") {
    return compact({
      ...base,
      number: positiveInteger(payload.number),
      url: githubUrl(payload.url),
      state: boundedString(payload.state, 40),
      merged: payload.merged === true,
      mergedAt: isoDate(payload.mergedAt),
      updatedAt: isoDate(payload.updatedAt),
      headRef: boundedString(payload.headRef, 300),
      headSha: commitSha(payload.headSha),
      baseRef: boundedString(payload.baseRef, 300),
      baseSha: commitSha(payload.baseSha),
    });
  }
  if (event.event === "installation_repositories") {
    const repositoryIds = (value: unknown) => Array.isArray(value)
      ? value.slice(0, 1_000).flatMap((item) => identifier(item) ?? [])
      : [];
    return compact({
      ...base,
      repositorySelection: boundedString(payload.repositorySelection, 40),
      repositoriesAdded: repositoryIds(payload.repositoriesAdded),
      repositoriesRemoved: repositoryIds(payload.repositoriesRemoved),
    });
  }
  if (event.event === "installation") {
    return compact({
      ...base,
      accountId: identifier(payload.accountId),
      accountLogin: boundedString(payload.accountLogin, 100),
      repositorySelection: boundedString(payload.repositorySelection, 40),
    });
  }
  return compact(base);
}

export function githubConnectionEventBindings(rows: Array<{
  grant: typeof connectionGrants.$inferSelect;
  connection: typeof toolConnections.$inferSelect;
}>): GitHubBinding[] {
  return rows.flatMap(({ grant, connection }) => {
    const config = asRecord(connection.config);
    const oauth = asRecord(config.oauth);
    if (config.sourceTemplateKey !== "github" || oauth.connectorProfile !== "github.code") return [];
    const github = grant.providerTenant?.github;
    if (!github || grant.status !== "active") return [];
    const subject = grant.kind === "agent" && grant.subjectAgentId
      ? `agent:${grant.subjectAgentId}`
      : grant.kind === "user" && grant.subjectUserId
        ? grant.subjectUserId
        : null;
    if (!subject) return [];
    return github.installationIds.map((installationId) => ({
      id: `${grant.id}_${installationId}`,
      companyId: grant.companyId,
      connectionId: connection.id,
      grantId: grant.id,
      subject,
      installationId,
      providerTenant: grant.providerTenant!,
    }));
  });
}

export function githubSnapshotUpdate(payload: Record<string, unknown>) {
  const repository = nonEmptyString(payload.repository);
  const number = positiveInteger(payload.number);
  if (!repository || !number) return null;
  const state = nonEmptyString(payload.state) ?? "unknown";
  const merged = payload.merged === true;
  const [owner, repo, ...extra] = repository.split("/");
  if (!owner || !repo || extra.length > 0) return null;
  return {
    repository,
    owner,
    repo,
    number,
    externalId: `${repository}#pull/${number}`,
    state,
    merged,
    statusKey: merged ? "merged" : state === "closed" ? "closed" : "open",
    statusLabel: merged ? "Merged" : state === "closed" ? "Closed" : "Open",
    statusCategory: merged ? "succeeded" : state === "closed" ? "closed" : "open",
    statusTone: merged ? "success" : state === "closed" ? "muted" : "info",
    statusIconKey: merged ? "git-merge" : state === "closed" ? "x-circle" : "git-pull-request",
    data: {
      provider: "github",
      owner,
      repo,
      number,
      state,
      merged,
      ...(nonEmptyString(payload.url) ? { url: nonEmptyString(payload.url) } : {}),
      ...(nonEmptyString(payload.mergedAt) ? { mergedAt: nonEmptyString(payload.mergedAt) } : {}),
      ...(nonEmptyString(payload.headRef) ? { headRef: nonEmptyString(payload.headRef) } : {}),
      ...(nonEmptyString(payload.headSha) ? { headSha: nonEmptyString(payload.headSha) } : {}),
      ...(nonEmptyString(payload.baseRef) ? { baseRef: nonEmptyString(payload.baseRef) } : {}),
      ...(nonEmptyString(payload.baseSha) ? { baseSha: nonEmptyString(payload.baseSha) } : {}),
    },
    remoteVersion: nonEmptyString(payload.updatedAt),
  } as const;
}

// Failed lease polls back off exponentially from the delivery worker's 5s
// retry, with jitter, and never sooner than the broker's Retry-After. Every
// stack retrying a failed lease on a fixed 5s schedule turns a brief broker
// slowdown into a fleet-wide retry storm that keeps the broker overloaded.
// The cap bounds how long a recovered broker waits for this instance.
const LEASE_FAILURE_BACKOFF_BASE_MS = 5_000;
const LEASE_FAILURE_BACKOFF_MAX_MS = 60_000;

/** Delay before the next lease poll after `failures` consecutive failures. */
export function connectionEventLeaseBackoffMs(failures: number, retryAfterMs: number | undefined, random: () => number): number {
  const ceiling = Math.min(LEASE_FAILURE_BACKOFF_MAX_MS, LEASE_FAILURE_BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(failures - 1, 16)));
  // Equal jitter: at least half the step, so instances that failed together spread out.
  const jittered = Math.round(ceiling / 2 + (ceiling / 2) * Math.min(1, Math.max(0, random())));
  return Math.max(jittered, Math.min(retryAfterMs ?? 0, LEASE_FAILURE_BACKOFF_MAX_MS * 5));
}

export function companyAllowedInScope(scope: CompanyScopeFilter, companyId: string): boolean {
  if (scope.mode === "all") return true;
  if (scope.mode === "only") return scope.companyIds.has(companyId);
  return !scope.companyIds.has(companyId);
}

export function singleScopedCompanyId(scope: CompanyScopeFilter): string | undefined {
  if (scope.mode === "only" && scope.companyIds.size === 1) {
    return scope.companyIds.values().next().value;
  }
  return undefined;
}

export function scopeFilterOptions(scope: CompanyScopeFilter): {
  companyId?: string;
  isCompanyAllowed?: (companyId: string) => boolean;
} | undefined {
  if (scope.mode === "all") return undefined;
  const companyId = singleScopedCompanyId(scope);
  return {
    ...(companyId ? { companyId } : {}),
    isCompanyAllowed: (candidate: string) => companyAllowedInScope(scope, candidate),
  };
}

export function createDrainRetryState(): DrainRetryState {
  return { failures: 0, backoffUntil: 0, nextPollAt: 0, emptyPolls: 0 };
}

export function recordDrainLeaseFailure(
  state: DrainRetryState,
  nowMs: number,
  error: unknown,
  random: () => number,
  backoffMs: (failures: number, retryAfterMs: number | undefined, random: () => number) => number,
): void {
  state.failures += 1;
  const retryAt = error instanceof PaperclipCloudConnectorError ? error.retryAt : undefined;
  state.backoffUntil = nowMs + backoffMs(
    state.failures,
    retryAt === undefined ? undefined : retryAt - nowMs,
    random,
  );
  // A failed lease still owes a retry, even for an instance/company that
  // otherwise waits for event wakes, so its deadline is the end of the backoff.
  state.nextPollAt = state.backoffUntil;
}

export function recordDrainLeaseSuccess(
  state: DrainRetryState,
  nowMs: number,
  input: {
    hasConsumer: boolean;
    forcePolling: boolean;
    eventWakeVersion: 1 | null | undefined;
    hasBots: boolean;
    hadEvents: boolean;
  },
): void {
  state.failures = 0;
  state.backoffUntil = 0;
  const pushIdle = !input.hasConsumer || (!input.forcePolling && input.eventWakeVersion === 1);
  if (!input.hadEvents) {
    state.emptyPolls += 1;
    state.nextPollAt = pushIdle
      ? Number.POSITIVE_INFINITY
      : nowMs + Math.min(input.hasBots ? 15_000 : 5 * 60_000, 5_000 * (2 ** Math.min(state.emptyPolls, 6)));
    return;
  }
  state.emptyPolls = 0;
  state.nextPollAt = pushIdle ? Number.POSITIVE_INFINITY : nowMs + 5_000;
}

/**
 * Extract the target companyId from a leased Photon or Slack event packet so
 * scoped drains can reject cross-company deliveries fail-closed.
 */
export function extractScopedEventCompanyId(event: LeasedEvent): string | null {
  if (event.provider === "imessage-photon") {
    return nonEmptyString(asRecord(asRecord(event.payload.photonEvent).binding).companyId);
  }
  if (event.provider !== "slack") return null;
  if (event.payload.slackFormOpen !== undefined) {
    return nonEmptyString(asRecord(asRecord(asRecord(event.payload.slackFormOpen).operation).binding).companyId);
  }
  if (event.payload.slackCallback !== undefined) {
    return nonEmptyString(asRecord(event.payload.slackCallback).companyId);
  }
  return nonEmptyString(asRecord(event.payload.slackEvent).companyId);
}

/**
 * Compute mutually disjoint company scopes for an active managed webhook-broker
 * plugin and any legacy-connector fallback needed for companies that disabled
 * the managed plugin or sit outside its `enabledCompanies` allowlist.
 */
export async function resolveManagedPluginScopes(
  db: Db,
  managedPlugin: { pluginId: string; pluginKey: string },
  thirdPartyCompanyIds: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<{
  managedScope: CompanyScopeFilter;
  legacyFallbackScope: CompanyScopeFilter | null;
}> {
  const settingsRows = await db
    .select({
      companyId: pluginCompanySettings.companyId,
      enabled: pluginCompanySettings.enabled,
    })
    .from(pluginCompanySettings)
    .where(
      and(
        eq(pluginCompanySettings.pluginId, managedPlugin.pluginId),
        eq(pluginCompanySettings.enabled, false),
      ),
    );
  const disabledIds = new Set(
    settingsRows
      .filter((row) => row.enabled === false && typeof row.companyId === "string" && row.companyId.length > 0)
      .map((row) => row.companyId),
  );

  let hasEnabledCompaniesScope = false;
  let allowlistedCompanies: readonly string[] = [];
  try {
    hasEnabledCompaniesScope = hasManagedPluginEnabledCompaniesScope(managedPlugin.pluginKey, env);
    if (hasEnabledCompaniesScope) {
      allowlistedCompanies = managedPluginEnabledCompanies(managedPlugin.pluginKey, env);
    }
  } catch {
    hasEnabledCompaniesScope = false;
  }

  if (!hasEnabledCompaniesScope) {
    const legacyCompanyIds = [...disabledIds].filter((id) => !thirdPartyCompanyIds.has(id));
    const excludedFromManaged = new Set<string>([...disabledIds, ...thirdPartyCompanyIds]);
    return {
      managedScope: excludedFromManaged.size > 0
        ? { mode: "exclude", companyIds: excludedFromManaged }
        : { mode: "all" },
      legacyFallbackScope: legacyCompanyIds.length > 0
        ? { mode: "only", companyIds: new Set(legacyCompanyIds) }
        : null,
    };
  }

  const configRows = await db
    .select({ companyId: pluginConfig.companyId })
    .from(pluginConfig)
    .where(eq(pluginConfig.pluginId, managedPlugin.pluginId));
  const explicitConfigIds = configRows
    .map((row) => row.companyId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const managedAllowedIds = new Set<string>(
    [...allowlistedCompanies, ...explicitConfigIds].filter(
      (id) => !disabledIds.has(id) && !thirdPartyCompanyIds.has(id),
    ),
  );
  const excludedFromLegacy = new Set<string>([...managedAllowedIds, ...thirdPartyCompanyIds]);
  return {
    managedScope: { mode: "only", companyIds: managedAllowedIds },
    legacyFallbackScope: excludedFromLegacy.size > 0
      ? { mode: "exclude", companyIds: excludedFromLegacy }
      : { mode: "all" },
  };
}

export async function resolveDrainConsumerIdentity(
  db: Db,
  connector: EventBrokerConnector,
  scope: CompanyScopeFilter,
  snapshot: DrainConsumerSnapshot,
  diagnostics: {
    nowMs: number;
    getNextDiagnosticAt: () => number;
    setNextDiagnosticAt: (at: number) => void;
  },
): Promise<{
  identity: { subject: string; companyId: string } | null;
  hasConsumer: boolean;
  bindings: GitHubBinding[];
  bots: Array<typeof chatEndpoints.$inferSelect>;
}> {
  const bindings = scope.mode === "all"
    ? snapshot.allBindings
    : snapshot.allBindings.filter((binding) => companyAllowedInScope(scope, binding.companyId));
  const githubBots = scope.mode === "all"
    ? snapshot.allGithubBots
    : snapshot.allGithubBots.filter((bot) => companyAllowedInScope(scope, bot.companyId));
  const slackBots = scope.mode === "all"
    ? snapshot.allSlackBots
    : snapshot.allSlackBots.filter((bot) => companyAllowedInScope(scope, bot.companyId));
  const bots = [...githubBots, ...slackBots];

  let identity: { subject: string; companyId: string } | null = bindings[0]
    ?? (bots[0] ? { subject: "github-bot-events", companyId: bots[0].companyId } : null);
  let hasConsumer = bindings.length > 0 || bots.length > 0;
  const filterOpts = scopeFilterOptions(scope);

  if (scope.mode === "only" && scope.companyIds.size === 0) {
    return { identity: null, hasConsumer: false, bindings: [], bots: [] };
  }

  if (!identity) {
    // Only probe plugin identity lazily when a drain actually needs retained
    // Slack-form or Photon consumer discovery (never during plan discovery or backoff).
    if (connector.ensureIdentity) {
      await connector.ensureIdentity();
    }
    try {
      const retained = await readSlackFormRetainedConsumer(db, connector, filterOpts);
      identity = retained.owner;
      hasConsumer ||= retained.owner !== null;
      if (retained.attention.length && diagnostics.nowMs >= diagnostics.getNextDiagnosticAt()) {
        diagnostics.setNextDiagnosticAt(diagnostics.nowMs + 300_000);
        logger.warn(
          { reason: "form_retained_owner_invalid", count: retained.attention.length },
          "Slack form custody requires attention",
        );
      }
    } catch {
      if (diagnostics.nowMs >= diagnostics.getNextDiagnosticAt()) {
        diagnostics.setNextDiagnosticAt(diagnostics.nowMs + 300_000);
        logger.warn({ reason: "form_retained_owner_unavailable" }, "Slack form custody requires attention");
      }
    }
  }

  if (!identity && connector.instanceIdentity) {
    try {
      const retained = await readPhotonRetainedConsumer(db, connector.instanceIdentity(), filterOpts);
      identity = retained.owner;
      hasConsumer ||= retained.owner !== null;
      if (retained.attention.length) {
        logger.warn(
          { reason: "photon_retained_owner_invalid", count: retained.attention.length },
          "Photon custody requires attention",
        );
      }
    } catch {
      logger.warn({ reason: "photon_retained_owner_unavailable" }, "Photon custody requires attention");
    }
  }

  if (!identity) {
    const scopeCondition = scope.mode === "only"
      ? inArray(connectionGrants.companyId, [...scope.companyIds])
      : scope.mode === "exclude" && scope.companyIds.size > 0
        ? notInArray(connectionGrants.companyId, [...scope.companyIds])
        : undefined;
    const historyRows = await db
      .select({ grant: connectionGrants, connection: toolConnections })
      .from(connectionGrants)
      .innerJoin(
        toolConnections,
        and(
          eq(toolConnections.id, connectionGrants.connectionId),
          eq(toolConnections.companyId, connectionGrants.companyId),
        ),
      )
      .where(
        and(
          scopeCondition,
          sql`${toolConnections.config}->>'sourceTemplateKey' = 'github'`,
          sql`${toolConnections.config}->'oauth'->>'connectorProfile' = 'github.code'`,
        ),
      )
      .limit(scope.mode === "all" ? 1 : 25);
    for (const history of historyRows) {
      const grant = history.grant;
      if (!companyAllowedInScope(scope, grant.companyId)) continue;
      const subject = grant.kind === "agent" && grant.subjectAgentId
        ? `agent:${grant.subjectAgentId}`
        : grant.kind === "user"
          ? grant.subjectUserId
          : null;
      if (subject) {
        identity = { subject, companyId: grant.companyId };
        break;
      }
    }
  }

  if (!identity) {
    const scopeCondition = scope.mode === "only"
      ? inArray(chatEndpoints.companyId, [...scope.companyIds])
      : scope.mode === "exclude" && scope.companyIds.size > 0
        ? notInArray(chatEndpoints.companyId, [...scope.companyIds])
        : undefined;
    const historyRows = await db
      .select()
      .from(chatEndpoints)
      .where(
        and(
          scopeCondition,
          sql`(${chatEndpoints.provider} = 'github' AND ${chatEndpoints.setup}->'github'->>'cloudRegistrationId' is not null) OR (${chatEndpoints.provider} = 'slack' AND ${chatEndpoints.setup}->'slackCloudEvents' is not null)`,
        ),
      )
      .limit(scope.mode === "all" ? 1 : 25);
    const matched = historyRows.find((row) => companyAllowedInScope(scope, row.companyId));
    if (matched) {
      identity = { subject: "github-bot-events", companyId: matched.companyId };
    }
  }

  return { identity, hasConsumer, bindings, bots };
}

export type NegotiationTarget =
  | { kind: "global"; connector: EventBrokerConnector | null }
  | { kind: "company"; companyId: string }
  | { kind: "connector"; connector: EventBrokerConnector };

export type NegotiationPass = {
  id: number;
  activeLeaseDrains: Set<DrainTarget>;
};

type Negotiation = {
  key: string;
  target: NegotiationTarget;
  pass: number;
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
  detach(): void;
};

export function createEventWakeNegotiator(deps: {
  forcePolling: boolean;
  isPluginCapable: () => boolean;
  explicitConnector: EventBrokerConnector | undefined;
  currentConnector: () => EventBrokerConnector | null;
  currentLegacyConnector: () => EventBrokerConnector | null;
  getCachedCompanyConnector: (companyId: string) => EventBrokerConnector | null;
}) {
  let passSequence = 0;
  let activePass: NegotiationPass | null = null;
  let nextConnectorKey = 0;
  const connectorKeys = new WeakMap<EventBrokerConnector, number>();
  // At most the active lease and its next pass per target; waiting endpoints share promises.
  const negotiations = new Map<string, Negotiation>();
  const confirmedEnrollment = Promise.resolve();

  function matchesDrain(target: NegotiationTarget, drain: DrainTarget): boolean {
    if (target.kind === "global") return drain.isPrimary;
    if (target.kind === "connector") return target.connector === drain.connector;
    return companyAllowedInScope(drain.scope, target.companyId);
  }

  function finish(value: Negotiation, error?: unknown) {
    if (negotiations.get(value.key) === value) negotiations.delete(value.key);
    value.detach();
    if (error !== undefined) value.reject(error); else value.resolve();
  }

  return {
    hasPending: () => negotiations.size > 0,
    hasPendingForDrain(drain: DrainTarget): boolean {
      for (const value of negotiations.values()) {
        if (matchesDrain(value.target, drain)) return true;
      }
      return false;
    },
    beginPass(): NegotiationPass {
      const pass: NegotiationPass = { id: ++passSequence, activeLeaseDrains: new Set() };
      activePass = pass;
      return pass;
    },
    endPass(pass: NegotiationPass): void {
      if (activePass === pass) activePass = null;
    },
    settleForDrain(pass: NegotiationPass, drain: DrainTarget, error?: unknown): void {
      for (const value of [...negotiations.values()]) {
        if (!matchesDrain(value.target, drain)) continue;
        if (value.target.kind === "global" && value.target.connector && value.target.connector !== drain.connector) {
          finish(value, new Error("Connection event connector changed"));
          continue;
        }
        const confirmed = error === undefined && drain.connector.eventWakeVersion?.() === 1;
        if (confirmed || value.pass <= pass.id) {
          finish(value, confirmed ? undefined : error ?? new Error("Cloud did not accept event-wake enrollment"));
        }
      }
    },
    settlePass(passId: number, error: unknown): void {
      for (const value of [...negotiations.values()]) {
        if (value.pass <= passId) finish(value, error);
      }
    },
    declineAll(): void {
      for (const value of [...negotiations.values()]) {
        finish(value, new Error("Connection event enrollment dispatch is paused"));
      }
    },
    join(
      signal: AbortSignal,
      joinOptions?: { companyId?: string; connector?: EventBrokerConnector },
    ): Promise<void> {
      if (signal.aborted) return Promise.reject(signal.reason);
      if (deps.forcePolling) {
        return Promise.reject(new Error("Authenticated push enrollment is unavailable in polling fallback"));
      }
      const pluginCapable = deps.isPluginCapable();
      let target: NegotiationTarget;
      let targetKey: string;
      if (joinOptions?.connector) {
        if (joinOptions.connector.eventWakeVersion?.() === 1) return confirmedEnrollment;
        let id = connectorKeys.get(joinOptions.connector);
        if (id === undefined) {
          id = ++nextConnectorKey;
          connectorKeys.set(joinOptions.connector, id);
        }
        target = { kind: "connector", connector: joinOptions.connector };
        targetKey = `connector:${id}`;
      } else if (joinOptions?.companyId) {
        const companyId = joinOptions.companyId;
        if (deps.explicitConnector) {
          if (deps.explicitConnector.eventWakeVersion?.() === 1) return confirmedEnrollment;
        } else {
          const cachedCompany = deps.getCachedCompanyConnector(companyId);
          if (cachedCompany) {
            if (cachedCompany.eventWakeVersion?.() === 1) return confirmedEnrollment;
          } else if (!pluginCapable) {
            const legacy = deps.currentLegacyConnector();
            if (!legacy) {
              return Promise.reject(new Error("Authenticated push enrollment is unavailable in polling fallback"));
            }
            if (legacy.eventWakeVersion?.() === 1) return confirmedEnrollment;
          }
        }
        target = { kind: "company", companyId };
        targetKey = `company:${companyId}`;
      } else {
        const connector = deps.currentConnector();
        if (!connector && !pluginCapable) {
          return Promise.reject(new Error("Authenticated push enrollment is unavailable in polling fallback"));
        }
        if (connector?.eventWakeVersion?.() === 1) return confirmedEnrollment;
        if (connector) {
          for (const value of [...negotiations.values()]) {
            if (value.target.kind === "global" && value.target.connector && value.target.connector !== connector) {
              finish(value, new Error("Connection event connector changed"));
            }
          }
        }
        target = { kind: "global", connector };
        targetKey = "global";
      }
      const isActiveLease = activePass
        ? [...activePass.activeLeaseDrains].some((drain) => matchesDrain(target, drain))
        : false;
      const pass = isActiveLease ? activePass!.id : passSequence + 1;
      const key = `${pass}:${targetKey}`;
      const existing = negotiations.get(key);
      if (existing) return existing.promise;
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      const aborted = () => finish(value, signal.reason ?? new Error("Connection event owner stopped"));
      const value: Negotiation = {
        key,
        target,
        pass,
        promise,
        resolve,
        reject,
        detach: () => signal.removeEventListener("abort", aborted),
      };
      negotiations.set(key, value);
      signal.addEventListener("abort", aborted, { once: true });
      return promise;
    },
  };
}
