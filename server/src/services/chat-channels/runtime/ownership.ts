import { isLeasedChatEndpoint, receiverLeaseKey as leaseKeyForProvider } from "./receiver-policy.js";
import type { EndpointRow, DbTransaction, RuntimeContext, InboundRuntimeContext } from "../runtime-types.js";
import { randomUUID } from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import { chatEndpointLeases } from "@paperclipai/db";
import { conflict } from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import type { Db } from "@paperclipai/db";
import type { ChatRuntime } from "../../chat-runtime.js";
import { columnPlaceholder, preparedStatement } from "../../prepared-statements.js";
import type { createChatMessageLifecycle } from "../inbound/lifecycle.js";
import type { DiscordGatewayOwnership } from "../runtime-types.js";

const insertReceiverLeaseStatement = preparedStatement((db) =>
  db
    .insert(chatEndpointLeases)
    .values({
      companyId: sql.placeholder("companyId"),
      endpointId: sql.placeholder("endpointId"),
      leaseKey: sql.placeholder("leaseKey"),
      token: sql.placeholder("token"),
      expiresAt: sql`${columnPlaceholder("expiresAt", chatEndpointLeases.expiresAt)}`,
    })
    .onConflictDoNothing()
    .returning({ id: chatEndpointLeases.id })
    .prepare("chat_receiver_lease_insert"),
);

const reclaimReceiverLeaseStatement = preparedStatement((db) =>
  db
    .update(chatEndpointLeases)
    .set({
      token: sql`${sql.placeholder("token")}`,
      expiresAt: sql`${columnPlaceholder("expiresAt", chatEndpointLeases.expiresAt)}`,
      updatedAt: sql`${columnPlaceholder("now", chatEndpointLeases.updatedAt)}`,
    })
    .where(
      and(
        eq(chatEndpointLeases.companyId, sql.placeholder("companyId")),
        eq(chatEndpointLeases.endpointId, sql.placeholder("endpointId")),
        eq(chatEndpointLeases.leaseKey, sql.placeholder("leaseKey")),
        lte(chatEndpointLeases.expiresAt, columnPlaceholder("now", chatEndpointLeases.expiresAt)),
      ),
    )
    .returning({ id: chatEndpointLeases.id })
    .prepare("chat_receiver_lease_reclaim"),
);

const releaseReceiverLeaseStatement = preparedStatement((db) =>
  db
    .delete(chatEndpointLeases)
    .where(
      and(
        eq(chatEndpointLeases.companyId, sql.placeholder("companyId")),
        eq(chatEndpointLeases.endpointId, sql.placeholder("endpointId")),
        eq(chatEndpointLeases.leaseKey, sql.placeholder("leaseKey")),
        eq(chatEndpointLeases.token, sql.placeholder("token")),
      ),
    )
    .prepare("chat_receiver_lease_release"),
);
type OwnershipOptions = {
  runtime: Pick<ChatRuntime, "get" | "removeEndpoint">;
  runtimeVersions: Map<string, string>;
  runtimeCallbackEndpoint: Parameters<typeof createChatMessageLifecycle>[1]["runtimeCallbackEndpoint"];
  redactError: (error: unknown) => string;
  leasedChatProvider: (provider: string) => boolean;
  discordGatewayOwnerships: Map<string, DiscordGatewayOwnership>;
  discordGatewayStopTasks: Set<Promise<void>>;
  isShuttingDown: () => boolean;
  isRuntimeInitializing: (endpointId: string, context: RuntimeContext) => boolean;
  onStopped?: (endpointId: string) => void;
  readonly discordGatewayLeaseTtlMs?: number;
  readonly discordGatewayLeaseRenewalIntervalMs?: number;
  readonly discordGatewayLeaseWaitMs?: number;
  readonly renewDiscordGatewayLease?: (input: { companyId: string; credentialFingerprint: string; endpointId: string; expiresAt: Date; generation: number; leaseKey: string; token: string }) => Promise<boolean>;
};
const DISCORD_GATEWAY_LEASE_TTL_MS = 15_000;
const DISCORD_GATEWAY_LEASE_WAIT_MS = 20_000;
const DISCORD_GATEWAY_LEASE_POLL_MS = 100;
export function createChatReceiverOwnership(db: Db, options: OwnershipOptions) {
  const { runtime, runtimeVersions, runtimeCallbackEndpoint, redactError, leasedChatProvider, discordGatewayOwnerships, discordGatewayStopTasks } = options;
  const finiteLeaseOwners = new Map<DiscordGatewayOwnership, Promise<void>>();
  function discordGatewayNotOwnedError() {
    return conflict(
      "Another Paperclip server owns this Discord Gateway connection; retry shortly",
      { code: "chat_discord_gateway_not_owned" },
    );
  }

  function isDiscordGatewayNotOwnedError(error: unknown): boolean {
    return Boolean(
      error &&
      typeof error === "object" &&
      "details" in error &&
      error.details &&
      typeof error.details === "object" &&
      "code" in error.details &&
      error.details.code === "chat_discord_gateway_not_owned",
    );
  }

  async function releaseDiscordGatewayLeaseRow(
    ownership: DiscordGatewayOwnership,
  ): Promise<void> {
    await releaseReceiverLeaseStatement(db)
      .execute({
        companyId: ownership.companyId,
        endpointId: ownership.endpointId,
        leaseKey: ownership.leaseKey,
        token: ownership.token,
      })
      .catch((error) => {
        logger.warn(
          {
            endpointId: ownership.endpointId,
            error: redactError(error),
          },
          "could not release Discord Gateway ownership lease",
        );
      });
  }

  async function stopDiscordGatewayOwnership(
    ownership: DiscordGatewayOwnership,
    stopOptions: { removeRuntime?: boolean; notifyStopped?: boolean } = {},
  ): Promise<void> {
    if (ownership.stopPromise) return ownership.stopPromise;
    ownership.stopping = true;
    if (ownership.renewTimer) {
      clearInterval(ownership.renewTimer);
      ownership.renewTimer = null;
    }
    const finiteBody = finiteLeaseOwners.get(ownership);
    ownership.stopPromise = (async () => {
      if (finiteBody) {
        // Renewal loss can enter stop while this finite operation is still
        // retaining a real provider result. Fence now, release only after its
        // body and the already-started renewal have both settled.
        await finiteBody;
        const renewal = ownership.renewal;
        if (renewal) await renewal;
      }
      if (
        !options.isShuttingDown() &&
        stopOptions.removeRuntime !== false &&
        ownership.context.endpointRuntime &&
        runtime.get(ownership.endpointId) === ownership.context.endpointRuntime
      ) {
        runtimeVersions.delete(ownership.endpointId);
        await runtime.removeEndpoint(ownership.endpointId).catch((error) => {
          logger.warn(
            {
              endpointId: ownership.endpointId,
              error: redactError(error),
            },
            "could not stop Discord Gateway after ownership loss",
          );
        });
      }
      // The listener is stopped before the lease is released. A standby can
      // therefore acquire immediately without overlapping Gateway sessions.
      // Service shutdown owns releasing lease rows and clearing the map after
      // runtime.shutdown() finishes so neither an in-flight stop nor an
      // init-failure stop during shutdown orphans a lease row.
      if (!options.isShuttingDown()) {
        await releaseDiscordGatewayLeaseRow(ownership);
        if (discordGatewayOwnerships.get(ownership.endpointId) === ownership) {
          discordGatewayOwnerships.delete(ownership.endpointId);
        }
        if (stopOptions.notifyStopped !== false) options.onStopped?.(ownership.endpointId);
      }
    })();
    const attempt = ownership.stopPromise;
    discordGatewayStopTasks.add(attempt);
    void attempt.then(() => { discordGatewayStopTasks.delete(attempt); }, () => {
      discordGatewayStopTasks.delete(attempt);
      // Preserve this finite owner for an ordinary same-owner cleanup retry;
      // never retain a rejected promise as a fake completed stop receipt.
      if (finiteBody && ownership.stopPromise === attempt) ownership.stopPromise = null;
    });
    return attempt;
  }

  function canRenewLocalOwnership(ownership: DiscordGatewayOwnership): boolean {
    if (
      options.isShuttingDown() ||
      ownership.stopping ||
      discordGatewayOwnerships.get(ownership.endpointId) !== ownership ||
      ownership.context.discordGatewayOwned !== true
    ) {
      return false;
    }
    if (finiteLeaseOwners.has(ownership)) return true;
    return ownership.context.endpointRuntime === undefined
      ? options.isRuntimeInitializing(ownership.endpointId, ownership.context)
      : runtime.get(ownership.endpointId) === ownership.context.endpointRuntime;
  }

  async function renewDiscordGatewayOwnership(
    ownership: DiscordGatewayOwnership,
  ): Promise<boolean> {
    if (!canRenewLocalOwnership(ownership)) return false;
    const proposedExpiresAt = new Date(
      Date.now() +
      (options.discordGatewayLeaseTtlMs ?? DISCORD_GATEWAY_LEASE_TTL_MS),
    );
    if (
      options.renewDiscordGatewayLease &&
      !(await options.renewDiscordGatewayLease({
        companyId: ownership.companyId,
        credentialFingerprint: ownership.context.credentialFingerprint,
        endpointId: ownership.endpointId,
        expiresAt: proposedExpiresAt,
        generation: ownership.context.generation,
        leaseKey: ownership.leaseKey,
        token: ownership.token,
      }))
    ) {
      return false;
    }
    return db.transaction(async (tx) => {
      const now = new Date();
      const current = await runtimeCallbackEndpoint(
        tx,
        ownership.endpointId,
        {
          credentialFingerprint: ownership.context.credentialFingerprint,
          generation: ownership.context.generation,
        },
        ["verifying", "active", "attention"],
      );
      if (!current || current.companyId !== ownership.companyId || !isLeasedChatEndpoint(current)
          || !canRenewLocalOwnership(ownership)) return false;
      const expiresAt = new Date(
        now.getTime() +
        (options.discordGatewayLeaseTtlMs ?? DISCORD_GATEWAY_LEASE_TTL_MS),
      );
      const renewed = await tx
        .update(chatEndpointLeases)
        .set({ expiresAt, updatedAt: now })
        .where(
          and(
            eq(chatEndpointLeases.companyId, ownership.companyId),
            eq(chatEndpointLeases.endpointId, ownership.endpointId),
            eq(chatEndpointLeases.leaseKey, ownership.leaseKey),
            eq(chatEndpointLeases.token, ownership.token),
          ),
        )
        .returning({ id: chatEndpointLeases.id });
      if (!renewed.length) return false;
      ownership.expiresAt = expiresAt;
      return true;
    });
  }

  async function renewDiscordGatewayOwnershipForMessageAdmission(
    tx: DbTransaction,
    endpointId: string,
    context: InboundRuntimeContext,
  ): Promise<
    | {
      kind: "owned";
      expiresAt: Date;
      ownership: DiscordGatewayOwnership;
    }
    | { kind: "lost"; ownership: DiscordGatewayOwnership | null }
  > {
    const ownership = discordGatewayOwnerships.get(endpointId);
    if (
      !ownership ||
      ownership.stopping ||
      ownership.context !== context ||
      context.discordGatewayOwned !== true ||
      context.endpointRuntime === undefined ||
      runtime.get(endpointId) !== context.endpointRuntime
    ) {
      return {
        kind: "lost",
        ownership: ownership?.context === context ? ownership : null,
      };
    }
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() +
      (options.discordGatewayLeaseTtlMs ?? DISCORD_GATEWAY_LEASE_TTL_MS),
    );
    const renewed = await tx
      .update(chatEndpointLeases)
      .set({ expiresAt, updatedAt: now })
      .where(
        and(
          eq(chatEndpointLeases.companyId, ownership.companyId),
          eq(chatEndpointLeases.endpointId, ownership.endpointId),
          eq(chatEndpointLeases.leaseKey, ownership.leaseKey),
          eq(chatEndpointLeases.token, ownership.token),
        ),
      )
      .returning({ id: chatEndpointLeases.id });
    return renewed.length
      ? { kind: "owned", expiresAt, ownership }
      : { kind: "lost", ownership };
  }

  function refreshDiscordGatewayOwnership(
    ownership: DiscordGatewayOwnership,
  ): Promise<void> {
    if (ownership.renewal) return ownership.renewal;
    ownership.renewal = renewDiscordGatewayOwnership(ownership)
      .then((owned) => {
        if (owned || options.isShuttingDown()) return;
        logger.warn(
          { endpointId: ownership.endpointId },
          "lost Discord Gateway ownership; stopping the local listener",
        );
        // A Gateway lifecycle callback can be the caller that discovers the
        // lost token. Fence it synchronously, but do not make that callback
        // await the Gateway task whose adapter notification may be waiting on
        // the callback itself. The tracked stop task is joined at shutdown.
        void stopDiscordGatewayOwnership(ownership);
      })
      .catch((error) => {
        if (options.isShuttingDown()) return;
        logger.warn(
          {
            endpointId: ownership.endpointId,
            error: redactError(error),
          },
          "Discord Gateway ownership renewal failed; stopping the local listener",
        );
        void stopDiscordGatewayOwnership(ownership);
      })
      .finally(() => {
        ownership.renewal = null;
      });
    return ownership.renewal;
  }

  async function ensureDiscordGatewayRuntimeIsCurrent(
    endpointId: string,
    context: RuntimeContext,
    verification?: { renewLease: true },
  ): Promise<boolean> {
    const ownership = discordGatewayOwnerships.get(endpointId);
    if (
      !ownership ||
      ownership.stopping ||
      ownership.context !== context ||
      context.discordGatewayOwned !== true ||
      context.endpointRuntime === undefined ||
      runtime.get(endpointId) !== context.endpointRuntime
    ) {
      return false;
    }
    if (verification?.renewLease) {
      if (ownership.renewal) await ownership.renewal;
      if (!canRenewLocalOwnership(ownership)) return false;
      await refreshDiscordGatewayOwnership(ownership);
      if (!canRenewLocalOwnership(ownership)) return false;
    } else if (ownership.expiresAt.getTime() <= Date.now()) {
      // A host can resume after the local TTL while its durable token is still
      // authoritative. Reclaim that exact token before accepting buffered
      // callbacks. A standby takeover changes the token, so the CAS fails and
      // the old listener remains fenced.
      await refreshDiscordGatewayOwnership(ownership);
    }
    return discordGatewayRuntimeIsCurrent(endpointId, context);
  }

  function startDiscordGatewayLeaseRenewal(
    ownership: DiscordGatewayOwnership,
  ): void {
    ownership.renewTimer = setInterval(
      () => {
        if (ownership.renewal || ownership.stopping) return;
        void refreshDiscordGatewayOwnership(ownership);
      },
      options.discordGatewayLeaseRenewalIntervalMs ??
      (options.discordGatewayLeaseTtlMs ?? DISCORD_GATEWAY_LEASE_TTL_MS) / 3,
    );
    ownership.renewTimer.unref?.();
  }

  async function acquireDiscordGatewayOwnership(
    endpoint: EndpointRow,
    context: RuntimeContext,
    waitForOwnership: boolean,
  ): Promise<DiscordGatewayOwnership | null> {
    const receiverLeaseKey = leaseKeyForProvider(endpoint.provider)!;
    const local = discordGatewayOwnerships.get(endpoint.id);
    if (local && finiteLeaseOwners.has(local)) return null;
    if (
      local &&
      !local.stopping &&
      local.context.version === context.version &&
      local.expiresAt.getTime() > Date.now()
    ) {
      return local;
    }
    if (local) await stopDiscordGatewayOwnership(local);

    const token = randomUUID();
    const deadline =
      Date.now() +
      (waitForOwnership
        ? (options.discordGatewayLeaseWaitMs ?? DISCORD_GATEWAY_LEASE_WAIT_MS)
        : 0);
    for (; ;) {
      if (options.isShuttingDown()) return null;
      const now = new Date();
      const expiresAt = new Date(
        now.getTime() +
        (options.discordGatewayLeaseTtlMs ?? DISCORD_GATEWAY_LEASE_TTL_MS),
      );
      const inserted = await insertReceiverLeaseStatement(db).execute({
        companyId: endpoint.companyId,
        endpointId: endpoint.id,
        leaseKey: receiverLeaseKey,
        token,
        expiresAt,
      });
      const reclaimed = inserted.length
        ? inserted
        : await reclaimReceiverLeaseStatement(db).execute({
            companyId: endpoint.companyId,
            endpointId: endpoint.id,
            leaseKey: receiverLeaseKey,
            token,
            expiresAt,
            now,
          });
      if (reclaimed.length) {
        const ownership: DiscordGatewayOwnership = {
          companyId: endpoint.companyId,
          context,
          endpointId: endpoint.id,
          expiresAt,
          leaseKey: receiverLeaseKey,
          renewal: null,
          renewTimer: null,
          stopPromise: null,
          stopping: false,
          token,
        };
        discordGatewayOwnerships.set(endpoint.id, ownership);
        startDiscordGatewayLeaseRenewal(ownership);
        return ownership;
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) =>
        setTimeout(resolve, DISCORD_GATEWAY_LEASE_POLL_MS),
      );
    }
  }

  /** Normal renewable receiver lease for a finite, allocation-free operation.
   * Never stops/replaces an existing local runtime merely to acquire authority. */
  async function withReceiverLease<T>(endpoint: EndpointRow, context: RuntimeContext,
    work: (ownership: DiscordGatewayOwnership) => Promise<T>): Promise<T> {
    const previous = discordGatewayOwnerships.get(endpoint.id);
    if (previous?.stopping && finiteLeaseOwners.has(previous)) {
      // A failed cleanup still owns this exact token; finish that same stop
      // before another normal operation can acquire new business authority.
      await stopDiscordGatewayOwnership(previous, { removeRuntime: false, notifyStopped: false });
      finiteLeaseOwners.delete(previous); previous.context.discordGatewayOwned = false;
    }
    if (discordGatewayOwnerships.has(endpoint.id) || runtime.get(endpoint.id)) throw discordGatewayNotOwnedError();
    const owned = await acquireDiscordGatewayOwnership(endpoint, context, false);
    if (!owned) throw discordGatewayNotOwnedError();
    let settled!: () => void;
    finiteLeaseOwners.set(owned, new Promise<void>(resolve => { settled = resolve; }));
    context.discordGatewayOwned = true;
    let result!: T;
    let primary: { error: unknown } | undefined;
    try { result = await work(owned); }
    catch (error) { primary = { error }; }
    finally { settled(); }
    try { await stopDiscordGatewayOwnership(owned, { removeRuntime: false, notifyStopped: false }); }
    catch (cleanup) {
      if (primary) throw new AggregateError([primary.error, cleanup], "Receiver operation and exact lease cleanup failed");
      throw cleanup;
    }
    finiteLeaseOwners.delete(owned); context.discordGatewayOwned = false;
    if (primary) throw primary.error;
    return result;
  }

  function discordGatewayRuntimeIsCurrent(
    endpointId: string,
    context: RuntimeContext,
  ): boolean {
    const ownership = discordGatewayOwnerships.get(endpointId);
    return (
      ownership !== undefined &&
      !ownership.stopping &&
      ownership.context === context &&
      ownership.expiresAt.getTime() > Date.now() &&
      context.discordGatewayOwned === true &&
      context.endpointRuntime !== undefined &&
      runtime.get(endpointId) === context.endpointRuntime
    );
  }
  return { withReceiverLease, discordGatewayNotOwnedError, isDiscordGatewayNotOwnedError, releaseDiscordGatewayLeaseRow, stopDiscordGatewayOwnership, renewDiscordGatewayOwnershipForMessageAdmission, ensureDiscordGatewayRuntimeIsCurrent, acquireDiscordGatewayOwnership, discordGatewayRuntimeIsCurrent };
}
