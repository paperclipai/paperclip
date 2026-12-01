import { randomBytes } from "node:crypto";
import { and, desc, eq, gte, ilike, inArray, lt, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { bankAccounts, bankConnections, bankTransactions, creditScores, externalInboxSources } from "@paperclipai/db";
import type {
  CreditBureau,
  CreditScoreEntry,
  CreditScoreSummary,
  FinanceAccount,
  FinanceConnectionStatus,
  FinanceProvider,
  FinanceTransaction,
} from "@paperclipai/shared";
import { FINANCE_PROVIDERS, isMercuryProvider, mercuryProvider, type MercuryKind } from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../../errors.js";
import { getConfiguredSecretProvider } from "../../secrets/configured-provider.js";
import { INFISICAL_SETUP_STEPS } from "../../secrets/infisical-provider.js";
import { getSecretProvider } from "../../secrets/provider-registry.js";
import type { SecretProviderModule } from "../../secrets/types.js";
import { secretService } from "../secrets.js";
import type { GogRunner } from "../external-inbox/gog.js";
import { fetchCreditScoreEmails } from "./credit-email.js";
import { fetchMercury, listMercuryAccounts } from "./mercury.js";
import {
  claimSetupToken,
  fetchSimplefin,
  SIMPLEFIN_BACKFILL_DAYS,
  SIMPLEFIN_HISTORY_DAYS,
  SIMPLEFIN_WINDOW_DAYS,
} from "./simplefin.js";
import type { FinanceFetch, FinanceFetchResult } from "./types.js";

/**
 * Finance: read-only balances and transactions from SimpleFIN Bridge and
 * Mercury, and credit scores from alert emails. Nothing in here, or in any
 * route over it, can move money, pay, transfer or change anything at an
 * institution. Provider credentials live in Paperclip's secret layer as
 * system-owned secrets (purpose finance_credential): hidden from the Secrets
 * list, refused for agent and environment bindings, and resolved only here.
 * A pasted value goes to the instance's default secret provider
 * (local_encrypted unless configured otherwise). Plain values never leave
 * this module.
 */

export const FINANCE_DAY_MS = 86_400_000;
/** Default automatic sync interval (SimpleFIN asks for a few syncs a day at most). */
export const FINANCE_SYNC_INTERVAL_MS = 6 * 60 * 60_000;
/** A manual Sync now inside this window is refused, to stay inside SimpleFIN's daily quota. */
export const FINANCE_MANUAL_COOLDOWN_MS = 10 * 60_000;
/** Overlap with the last sync so pending transactions that post are refreshed. */
const OVERLAP_DAYS = 7;
export const MAX_TRANSACTION_PAGE = 500;

type FinanceSecrets = Pick<ReturnType<typeof secretService>, "createSystemSecret" | "resolveSystemSecretValue" | "remove">;

/** What the Mercury card's "Link from Infisical" picker shows: names and paths, never values. */
export interface FinanceInfisicalOptions {
  configured: boolean;
  setupSteps: string[];
  secrets: Array<{ externalRef: string; name: string; path: string }>;
}

export interface FinanceDeps {
  fetchImpl?: FinanceFetch;
  secrets?: FinanceSecrets;
  /** The Infisical provider; defaults to the registered one. */
  infisical?: Pick<SecretProviderModule, "descriptor" | "listRemoteSecrets">;
  runGog?: GogRunner;
  now?: () => Date;
}

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : "Sync failed").slice(0, 500);
}

/** The only shape a finance amount leaves the server in: a decimal string with at most 2 places shown as stored. */
function amountOut(value: string | null): string | null {
  if (value === null) return null;
  const [whole, frac = ""] = value.split(".");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed.length >= 2 ? `${whole}.${trimmed}` : `${whole}.${trimmed.padEnd(2, "0")}`;
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`);
}

type ConnectionRow = typeof bankConnections.$inferSelect;

export function financeService(db: Db, deps: FinanceDeps = {}) {
  const now = () => deps.now?.() ?? new Date();
  const secrets = deps.secrets ?? secretService(db);
  /** Connections whose older SimpleFIN history this instance already tried to fetch. */
  const backfilled = new Set<string>();
  const infisical = () => deps.infisical ?? getSecretProvider("infisical");
  const SECRET_PURPOSE = "finance_credential" as const;

  async function getConnection(companyId: string, provider: ConnectionRow["provider"]) {
    const [row] = await db.select().from(bankConnections)
      .where(and(eq(bankConnections.companyId, companyId), eq(bankConnections.provider, provider)));
    return row ?? null;
  }

  async function listConnections(companyId: string): Promise<FinanceConnectionStatus[]> {
    const rows = await db.select().from(bankConnections).where(and(
      eq(bankConnections.companyId, companyId),
      inArray(bankConnections.provider, [...FINANCE_PROVIDERS]),
    ));
    const counts = await db.select({ connectionId: bankAccounts.connectionId, count: sql<number>`count(*)::int` })
      .from(bankAccounts).where(eq(bankAccounts.companyId, companyId)).groupBy(bankAccounts.connectionId);
    return FINANCE_PROVIDERS.map(provider => {
      const row = rows.find(r => r.provider === provider);
      return {
        provider,
        connected: Boolean(row?.credentialSecretId),
        lastSyncedAt: row?.lastSyncedAt?.toISOString() ?? null,
        lastAttemptAt: row?.lastAttemptAt?.toISOString() ?? null,
        lastError: row?.lastError ?? null,
        institutionErrors: row?.institutionErrors ?? [],
        accountCount: row ? counts.find(c => c.connectionId === row.id)?.count ?? 0 : 0,
      };
    });
  }

  /**
   * Stores the pasted value as a new system secret, points the connection at
   * it, then removes the secret it replaces. The secret's name carries no
   * part of the value.
   */
  async function saveCredential(companyId: string, userId: string, provider: FinanceProvider, value: string) {
    const label = provider === "simplefin" ? "SimpleFIN access URL"
      : provider === "mercury_personal" ? "Mercury API token (Personal)" : "Mercury API token (Work)";
    const secret = await secrets.createSystemSecret(companyId, {
      name: `Finance ${label} ${randomBytes(4).toString("hex")}`,
      provider: getConfiguredSecretProvider(),
      value,
      description: `Read-only ${label} for Finance. Server-only.`,
    }, SECRET_PURPOSE, { userId });
    return attachCredential(companyId, userId, provider, secret.id);
  }

  /**
   * Points the connection at a stored secret, then removes the secret it
   * replaces. If the connection can't be saved, the new secret is removed.
   */
  async function attachCredential(companyId: string, userId: string, provider: FinanceProvider, secretId: string) {
    const secret = { id: secretId };
    const previous = await getConnection(companyId, provider);
    let row: ConnectionRow;
    try {
      [row] = await db.insert(bankConnections)
        .values({ companyId, provider, connectedByUserId: userId, credentialSecretId: secret.id, lastError: null, institutionErrors: [] })
        .onConflictDoUpdate({
          target: [bankConnections.companyId, bankConnections.provider],
          set: { credentialSecretId: secret.id, connectedByUserId: userId, lastError: null, institutionErrors: [], updatedAt: now() },
        })
        .returning() as [ConnectionRow];
    } catch (error) {
      await secrets.remove(secret.id).catch(() => null);
      throw error;
    }
    if (previous?.credentialSecretId && previous.credentialSecretId !== secret.id) {
      await secrets.remove(previous.credentialSecretId).catch(() => null);
    }
    return row;
  }

  /** Claims a SimpleFIN Setup Token, stores the Access URL encrypted, then syncs. */
  async function connectSimplefin(input: { companyId: string; userId: string; setupToken: string }) {
    const accessUrl = await claimSetupToken(input.setupToken, deps.fetchImpl);
    const row = await saveCredential(input.companyId, input.userId, "simplefin", accessUrl);
    await syncConnection(row);
    return (await listConnections(input.companyId)).find(c => c.provider === "simplefin")!;
  }

  /** Checks a Mercury token with GET /accounts, stores it encrypted, then syncs. */
  async function connectMercury(input: { companyId: string; userId: string; apiKey: string; kind?: MercuryKind }) {
    const provider = mercuryProvider(input.kind);
    await listMercuryAccounts(input.apiKey, deps.fetchImpl);
    const row = await saveCredential(input.companyId, input.userId, provider, input.apiKey);
    await syncConnection(row);
    return (await listConnections(input.companyId)).find(c => c.provider === provider)!;
  }

  /**
   * Names of secrets in the instance's Infisical project, for picking the
   * Mercury token. Names and paths only: values are never read here. When the
   * INFISICAL_* settings are missing, says so with the setup steps.
   */
  async function listInfisicalSecrets(query?: string): Promise<FinanceInfisicalOptions> {
    const provider = infisical();
    if (!provider.descriptor().configured || !provider.listRemoteSecrets) {
      return { configured: false, setupSteps: [...INFISICAL_SETUP_STEPS], secrets: [] };
    }
    const listed = await provider.listRemoteSecrets({ providerConfig: null, query: query ?? null, pageSize: 100 });
    return {
      configured: true,
      setupSteps: [],
      secrets: listed.secrets.map(secret => ({
        externalRef: secret.externalRef,
        name: secret.name,
        path: typeof secret.metadata?.displayPath === "string" ? secret.metadata.displayPath : secret.name,
      })),
    };
  }

  /**
   * Links Mercury to a token kept in Infisical. Paperclip stores only the
   * reference; the value is read from Infisical when a sync runs. The token
   * is checked with GET /accounts before the connection is saved.
   */
  async function linkMercuryFromInfisical(input: { companyId: string; userId: string; externalRef: string; kind?: MercuryKind }) {
    const provider = mercuryProvider(input.kind);
    const which = provider === "mercury_personal" ? "Personal" : "Work";
    if (!infisical().descriptor().configured) {
      throw unprocessable("Infisical isn't set up on this Paperclip yet.");
    }
    if (!input.externalRef.startsWith("infisical://")) throw unprocessable("Pick a secret from Infisical");
    const secret = await secrets.createSystemSecret(input.companyId, {
      name: `Finance Mercury API token (${which}, Infisical) ${randomBytes(4).toString("hex")}`,
      provider: "infisical",
      managedMode: "external_reference",
      externalRef: input.externalRef,
      description: `Read-only Mercury API token (${which}) for Finance, read from Infisical. Server-only.`,
    }, SECRET_PURPOSE, { userId: input.userId });
    let row: ConnectionRow;
    try {
      const token = await secrets.resolveSystemSecretValue(
        input.companyId, secret.id, "latest", SECRET_PURPOSE, `finance-connect:${provider}`,
      );
      await listMercuryAccounts(token, deps.fetchImpl);
      row = await attachCredential(input.companyId, input.userId, provider, secret.id);
    } catch (error) {
      await secrets.remove(secret.id).catch(() => null);
      throw error;
    }
    await syncConnection(row);
    return (await listConnections(input.companyId)).find(c => c.provider === provider)!;
  }

  /** Forgets the credential and everything synced from it, in Paperclip only. */
  async function disconnect(companyId: string, provider: FinanceProvider) {
    const row = await getConnection(companyId, provider);
    await db.delete(bankConnections).where(and(eq(bankConnections.companyId, companyId), eq(bankConnections.provider, provider)));
    if (row?.credentialSecretId) await secrets.remove(row.credentialSecretId).catch(() => null);
    return listConnections(companyId);
  }

  async function storeResult(row: ConnectionRow, result: FinanceFetchResult) {
    const at = now();
    for (const account of result.accounts) {
      const [saved] = await db.insert(bankAccounts).values({
        companyId: row.companyId,
        connectionId: row.id,
        providerAccountId: account.providerAccountId,
        name: account.name,
        institution: account.institution,
        type: account.type,
        mask: account.mask,
        currency: account.currency,
        balance: account.balance,
        availableBalance: account.availableBalance,
        balanceDate: account.balanceDate,
        syncedAt: at,
      }).onConflictDoUpdate({
        target: [bankAccounts.connectionId, bankAccounts.providerAccountId],
        set: {
          name: account.name,
          institution: account.institution,
          type: account.type,
          mask: account.mask,
          currency: account.currency,
          balance: account.balance,
          availableBalance: account.availableBalance,
          balanceDate: account.balanceDate,
          syncedAt: at,
          updatedAt: at,
        },
      }).returning({ id: bankAccounts.id });
      for (const txn of account.transactions) {
        await db.insert(bankTransactions).values({
          companyId: row.companyId,
          accountId: saved!.id,
          providerTransactionId: txn.providerTransactionId,
          postedAt: txn.postedAt,
          amount: txn.amount,
          currency: txn.currency,
          description: txn.description,
          payee: txn.payee,
          memo: txn.memo,
          pending: txn.pending,
          syncedAt: at,
        }).onConflictDoUpdate({
          target: [bankTransactions.accountId, bankTransactions.providerTransactionId],
          set: {
            postedAt: txn.postedAt,
            amount: txn.amount,
            description: txn.description,
            payee: txn.payee,
            memo: txn.memo,
            pending: txn.pending,
            syncedAt: at,
            updatedAt: at,
          },
        });
      }
    }
  }

  /**
   * SimpleFIN returns at most 90 days per request, so a regular sync only sees
   * the last ~3 months. Once per connection (per server process), walk further
   * back one window at a time, up to SIMPLEFIN_BACKFILL_DAYS, and stop at the
   * first window with no transactions (the bank keeps no older history). Skipped
   * when older transactions are already stored. At most 4 extra requests, well
   * under SimpleFIN's daily budget. A failure here never marks the sync failed.
   */
  async function backfillSimplefin(row: ConnectionRow, accessUrl: string, at: Date) {
    if (backfilled.has(row.id)) return;
    backfilled.add(row.id);
    const windowMs = SIMPLEFIN_WINDOW_DAYS * FINANCE_DAY_MS;
    const oldestWanted = at.getTime() - SIMPLEFIN_BACKFILL_DAYS * FINANCE_DAY_MS;
    const accountIds = db.select({ id: bankAccounts.id }).from(bankAccounts).where(eq(bankAccounts.connectionId, row.id));
    const [older] = await db.select({ id: bankTransactions.id }).from(bankTransactions).where(and(
      inArray(bankTransactions.accountId, accountIds),
      lt(bankTransactions.postedAt, new Date(at.getTime() - windowMs - OVERLAP_DAYS * FINANCE_DAY_MS)),
    )).limit(1);
    if (older) return;
    let until = new Date(at.getTime() - windowMs);
    try {
      while (until.getTime() > oldestWanted) {
        const since = new Date(Math.max(until.getTime() - windowMs, oldestWanted));
        const result = await fetchSimplefin(accessUrl, { since, until, fetchImpl: deps.fetchImpl });
        if (!result.accounts.some(account => account.transactions.length > 0)) return;
        // Store older transactions only; leave today's balances from the main sync alone.
        await storeTransactions(row, result);
        until = since;
      }
    } catch {
      // Older history is a bonus; the regular sync already succeeded.
    }
  }

  /** Saves transactions for accounts already stored, without touching balances. */
  async function storeTransactions(row: ConnectionRow, result: FinanceFetchResult) {
    const at = now();
    const saved = await db.select({ id: bankAccounts.id, providerAccountId: bankAccounts.providerAccountId })
      .from(bankAccounts).where(eq(bankAccounts.connectionId, row.id));
    const byProviderId = new Map(saved.map(account => [account.providerAccountId, account.id]));
    for (const account of result.accounts) {
      const accountId = byProviderId.get(account.providerAccountId);
      if (!accountId) continue;
      for (const txn of account.transactions) {
        await db.insert(bankTransactions).values({
          companyId: row.companyId,
          accountId,
          providerTransactionId: txn.providerTransactionId,
          postedAt: txn.postedAt,
          amount: txn.amount,
          currency: txn.currency,
          description: txn.description,
          payee: txn.payee,
          memo: txn.memo,
          pending: txn.pending,
          syncedAt: at,
        }).onConflictDoNothing({ target: [bankTransactions.accountId, bankTransactions.providerTransactionId] });
      }
    }
  }

  async function syncConnection(row: ConnectionRow) {
    if (!row.credentialSecretId || (row.provider !== "simplefin" && !isMercuryProvider(row.provider))) return;
    const at = now();
    await db.update(bankConnections).set({ lastAttemptAt: at, updatedAt: at }).where(eq(bankConnections.id, row.id));
    const historyDays = row.provider === "simplefin" ? SIMPLEFIN_WINDOW_DAYS : SIMPLEFIN_HISTORY_DAYS;
    const fallback = new Date(at.getTime() - historyDays * FINANCE_DAY_MS);
    const overlap = row.lastSyncedAt ? new Date(row.lastSyncedAt.getTime() - OVERLAP_DAYS * FINANCE_DAY_MS) : fallback;
    const since = overlap > fallback ? overlap : fallback;
    try {
      const secret = await secrets.resolveSystemSecretValue(
        row.companyId, row.credentialSecretId, "latest", SECRET_PURPOSE, `finance-connection:${row.id}`,
      );
      const result = row.provider === "simplefin"
        ? await fetchSimplefin(secret, { since, fetchImpl: deps.fetchImpl })
        : await fetchMercury(secret, { since, fetchImpl: deps.fetchImpl });
      await storeResult(row, result);
      await db.update(bankConnections)
        .set({ lastSyncedAt: now(), lastError: null, institutionErrors: result.institutionErrors, updatedAt: now() })
        .where(eq(bankConnections.id, row.id));
      if (row.provider === "simplefin") await backfillSimplefin(row, secret, at);
    } catch (error) {
      await db.update(bankConnections)
        .set({ lastError: errorText(error), updatedAt: now() })
        .where(eq(bankConnections.id, row.id));
    }
  }

  /** Reads credit score alerts from the company's switched-on Gmail accounts. */
  async function syncCreditScores(companyId: string) {
    const gmail = await db.select({ account: externalInboxSources.account }).from(externalInboxSources).where(and(
      eq(externalInboxSources.companyId, companyId),
      eq(externalInboxSources.source, "gmail"),
      eq(externalInboxSources.enabled, true),
    ));
    if (gmail.length === 0) return;
    const at = now();
    const [status] = await db.insert(bankConnections)
      .values({ companyId, provider: "credit_email", lastAttemptAt: at })
      .onConflictDoUpdate({ target: [bankConnections.companyId, bankConnections.provider], set: { lastAttemptAt: at, updatedAt: at } })
      .returning({ id: bankConnections.id });
    const errors: string[] = [];
    for (const { account } of gmail) {
      try {
        const found = await fetchCreditScoreEmails(account, { run: deps.runGog, now: at });
        for (const score of found) {
          await db.insert(creditScores).values({
            companyId,
            source: score.source,
            account,
            externalId: score.externalId,
            bureau: score.bureau,
            score: score.score,
            change: score.change,
            reportedAt: score.reportedAt,
          }).onConflictDoNothing();
        }
      } catch (error) {
        errors.push(`${account}: ${errorText(error)}`);
      }
    }
    await db.update(bankConnections)
      .set(errors.length
        ? { lastError: errors.join("; ").slice(0, 500), updatedAt: now() }
        : { lastSyncedAt: now(), lastError: null, updatedAt: now() })
      .where(eq(bankConnections.id, status!.id));
  }

  /** Sync now from the UI. Refused when the last try was under 10 minutes ago. */
  async function syncNow(companyId: string, provider?: FinanceProvider) {
    const rows = await db.select().from(bankConnections).where(and(
      eq(bankConnections.companyId, companyId),
      inArray(bankConnections.provider, provider ? [provider] : [...FINANCE_PROVIDERS]),
    ));
    const connected = rows.filter(row => row.credentialSecretId);
    if (provider && connected.length === 0) throw notFound("That source isn't connected");
    const recent = connected.find(row => row.lastAttemptAt && now().getTime() - row.lastAttemptAt.getTime() < FINANCE_MANUAL_COOLDOWN_MS);
    if (recent) {
      const minutes = Math.ceil((FINANCE_MANUAL_COOLDOWN_MS - (now().getTime() - recent.lastAttemptAt!.getTime())) / 60_000);
      throw conflict(`Synced a moment ago. To stay inside SimpleFIN's daily limit, try again in ${minutes} min.`);
    }
    for (const row of connected) await syncConnection(row);
    if (!provider) await syncCreditScores(companyId);
    return listConnections(companyId);
  }

  /** Scheduler: every connection not tried within the interval, and credit scores on the same clock. */
  async function syncDue(intervalMs = FINANCE_SYNC_INTERVAL_MS) {
    const cutoff = new Date(now().getTime() - intervalMs);
    const due = await db.select().from(bankConnections).where(and(
      or(sql`${bankConnections.lastAttemptAt} is null`, lt(bankConnections.lastAttemptAt, cutoff)),
    ));
    for (const row of due) if (row.credentialSecretId) await syncConnection(row);
    const gmailCompanies = await db.selectDistinct({ companyId: externalInboxSources.companyId }).from(externalInboxSources)
      .where(and(eq(externalInboxSources.source, "gmail"), eq(externalInboxSources.enabled, true)));
    for (const { companyId } of gmailCompanies) {
      const status = await getConnection(companyId, "credit_email");
      if (!status?.lastAttemptAt || status.lastAttemptAt < cutoff) await syncCreditScores(companyId);
    }
    return due.length;
  }

  async function listAccounts(companyId: string): Promise<FinanceAccount[]> {
    const rows = await db.select({ account: bankAccounts, provider: bankConnections.provider })
      .from(bankAccounts)
      .innerJoin(bankConnections, eq(bankConnections.id, bankAccounts.connectionId))
      .where(eq(bankAccounts.companyId, companyId))
      .orderBy(bankConnections.provider, bankAccounts.institution, bankAccounts.name);
    return rows.map(({ account, provider }) => ({
      id: account.id,
      provider: provider as FinanceProvider,
      name: account.name,
      institution: account.institution,
      type: account.type,
      mask: account.mask,
      currency: account.currency,
      balance: amountOut(account.balance),
      availableBalance: amountOut(account.availableBalance),
      balanceDate: account.balanceDate?.toISOString() ?? null,
      syncedAt: account.syncedAt.toISOString(),
    }));
  }

  async function listTransactions(input: {
    companyId: string; accountId?: string; since?: Date; before?: Date; q?: string; limit?: number;
  }): Promise<FinanceTransaction[]> {
    const where = [eq(bankTransactions.companyId, input.companyId)];
    if (input.accountId) where.push(eq(bankTransactions.accountId, input.accountId));
    if (input.since) where.push(gte(bankTransactions.postedAt, input.since));
    if (input.before) where.push(lt(bankTransactions.postedAt, input.before));
    if (input.q) {
      const like = `%${escapeLike(input.q)}%`;
      where.push(or(
        ilike(bankTransactions.description, like),
        ilike(bankTransactions.payee, like),
        ilike(bankTransactions.memo, like),
      )!);
    }
    const rows = await db.select({ txn: bankTransactions, accountName: bankAccounts.name, institution: bankAccounts.institution })
      .from(bankTransactions)
      .innerJoin(bankAccounts, eq(bankAccounts.id, bankTransactions.accountId))
      .where(and(...where))
      .orderBy(sql`${bankTransactions.postedAt} desc nulls first`, desc(bankTransactions.createdAt))
      .limit(Math.min(input.limit ?? 100, MAX_TRANSACTION_PAGE));
    return rows.map(({ txn, accountName, institution }) => ({
      id: txn.id,
      accountId: txn.accountId,
      accountName,
      institution,
      postedAt: txn.postedAt?.toISOString() ?? null,
      amount: amountOut(txn.amount)!,
      currency: txn.currency,
      description: txn.description,
      payee: txn.payee,
      memo: txn.memo,
      pending: txn.pending,
    }));
  }

  async function creditScoreSummary(companyId: string, input: { bureau?: CreditBureau; since?: Date; limit?: number } = {}): Promise<CreditScoreSummary> {
    const where = [eq(creditScores.companyId, companyId)];
    if (input.bureau) where.push(eq(creditScores.bureau, input.bureau));
    if (input.since) where.push(gte(creditScores.reportedAt, input.since));
    const rows = await db.select().from(creditScores).where(and(...where))
      .orderBy(desc(creditScores.reportedAt)).limit(Math.min(input.limit ?? 50, 200));
    const entries: CreditScoreEntry[] = rows.map(row => ({
      id: row.id,
      source: row.source,
      bureau: row.bureau as CreditBureau | null,
      score: row.score,
      change: row.change,
      reportedAt: row.reportedAt.toISOString(),
    }));
    const latest: CreditScoreEntry[] = [];
    for (const entry of entries) {
      if (entry.score !== null && !latest.some(l => l.bureau === entry.bureau)) latest.push(entry);
    }
    const [gmail] = await db.select({ count: sql<number>`count(*)::int` }).from(externalInboxSources).where(and(
      eq(externalInboxSources.companyId, companyId),
      eq(externalInboxSources.source, "gmail"),
      eq(externalInboxSources.enabled, true),
    ));
    const status = await getConnection(companyId, "credit_email");
    return {
      latest,
      entries,
      gmailAccounts: gmail?.count ?? 0,
      lastSyncedAt: status?.lastSyncedAt?.toISOString() ?? null,
      lastError: status?.lastError ?? null,
    };
  }

  return {
    listConnections,
    connectSimplefin,
    connectMercury,
    listInfisicalSecrets,
    linkMercuryFromInfisical,
    disconnect,
    syncConnection,
    syncCreditScores,
    syncNow,
    syncDue,
    listAccounts,
    listTransactions,
    creditScoreSummary,
  };
}
