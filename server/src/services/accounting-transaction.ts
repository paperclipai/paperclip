import { eq, is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { accountingDb, companies, type Db } from "@paperclipai/db";
import { publishActivity, type ActivityPublication } from "./activity-log.js";
import { ensureCostSpendReadCacheHooks } from "./cost-spend-read-cache.js";
import { HttpError, notFound } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { withBudgetSpan } from "./budget-tracing.js";

const companyAccountingQueues = new WeakMap<object, Map<string, Promise<unknown>>>();

function enqueueCompanyAccounting<T>(targetDb: Db, companyId: string, fn: () => Promise<T>): Promise<T> {
  let queues = companyAccountingQueues.get(targetDb);
  if (!queues) {
    queues = new Map();
    companyAccountingQueues.set(targetDb, queues);
  }
  const previous = queues.get(companyId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(fn);
  const tracked = current.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    if (queues.get(companyId) === tracked) queues.delete(companyId);
  });
  queues.set(companyId, tracked);
  return current;
}

function hasMockedTransaction(db: Db): boolean {
  const txFn = (db as { transaction?: unknown }).transaction;
  return typeof txFn === "function" && "mock" in txFn;
}

function resolveAccountingDb(db: Db): Db {
  if (is(db, PgTransaction) || hasMockedTransaction(db)) return db;
  const targetDb = accountingDb(db);
  ensureCostSpendReadCacheHooks(targetDb);
  return targetDb;
}

export function pendingCompanyAccountingQueueCount(db: Db): number {
  return companyAccountingQueues.get(resolveAccountingDb(db))?.size ?? 0;
}

/** Serialize ledger and budget mutations in one company. Always acquire this
 * before locking a run or a policy, so concurrent writers use one lock order.
 * NO KEY UPDATE permits FK KEY SHARE locks held by recovery callers. */
export async function withAccountingTransaction<T>(db: Db, companyId: string, work: (tx: Db, publications: ActivityPublication[]) => Promise<T>): Promise<T> {
  const bypassPrivatePool = is(db, PgTransaction) || hasMockedTransaction(db);
  const targetDb = bypassPrivatePool ? db : resolveAccountingDb(db);
  const run = async () => {
    const publications: ActivityPublication[] = [];
    const result = await withBudgetSpan("budget.accounting.transaction", () => targetDb.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      const [company] = await withBudgetSpan("budget.accounting.lock_wait", () => tx.select({ id: companies.id }).from(companies)
        .where(eq(companies.id, companyId)).for("no key update"));
      if (!company) throw notFound("Company not found");
      return work(tx, publications);
    }));
    publishAccountingActivities(companyId, publications);
    return result;
  };
  return bypassPrivatePool ? run() : enqueueCompanyAccounting(targetDb, companyId, run);
}

/** Independent paid operations share a consistent snapshot, never a company
 * writer mutex. Only retry transactions PostgreSQL proves were rolled back;
 * an uncertain commit must be replayed by its durable operation identity.
 * A writer whose mutable reads are protected by an aggregate row lock can use
 * READ COMMITTED, so unrelated updates before that lock do not invalidate its
 * snapshot. Multi-aggregate readers keep the default consistent snapshot. */
export async function withOperationAccountingTransaction<T>(db: Db, companyId: string,
  work: (tx: Db, publications: ActivityPublication[]) => Promise<T>,
  options: { isolationLevel?: "read committed" } = {}): Promise<T> {
  return withAccountingTransactionRetry(db, companyId, async (tx, publications) => {
    const [company] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
    if (!company) throw notFound("Company not found");
    return work(tx, publications);
  }, options);
}

/** Like `withOperationAccountingTransaction`, but lets callers pipeline their
 * own `companies` lock query alongside sibling row locks in a single round trip
 * while still enforcing the company existence/tenant check in the shared helper
 * before `work` runs. */
export async function withPipelinedCompanyLockAccountingTransaction<
  T,
  TLocks extends { company: { id: string } | null | undefined },
>(
  db: Db,
  companyId: string,
  acquireLocks: (tx: Db) => Promise<TLocks>,
  work: (
    tx: Db,
    locks: Omit<TLocks, "company"> & { company: NonNullable<TLocks["company"]> },
    publications: ActivityPublication[],
  ) => Promise<T>,
  options: { isolationLevel?: "read committed" } = {},
): Promise<T> {
  return withAccountingTransactionRetry(db, companyId, async (tx, publications) => {
    const locks = await acquireLocks(tx);
    if (!locks.company || locks.company.id !== companyId) throw notFound("Company not found");
    return work(tx, locks as Omit<TLocks, "company"> & { company: NonNullable<TLocks["company"]> }, publications);
  }, options);
}

async function withAccountingTransactionRetry<T>(
  db: Db,
  companyId: string,
  runInTx: (tx: Db, publications: ActivityPublication[]) => Promise<T>,
  options: { isolationLevel?: "read committed" } = {},
): Promise<T> {
  const targetDb = resolveAccountingDb(db);
  for (let attempt = 0; ; attempt++) {
    const publications: ActivityPublication[] = [];
    try {
      // PostgreSQL's default transaction isolation level is already READ COMMITTED.
      // Omitting `{ isolationLevel: "read committed" }` avoids Drizzle emitting an
      // extra `SET TRANSACTION ISOLATION LEVEL READ COMMITTED` round-trip after BEGIN.
      const txOptions =
        options.isolationLevel === "read committed"
          ? undefined
          : { isolationLevel: options.isolationLevel ?? ("repeatable read" as const) };
      const result = await withBudgetSpan("budget.accounting.transaction", () =>
        txOptions
          ? targetDb.transaction(async (transaction) => {
              const tx = transaction as unknown as Db;
              return runInTx(tx, publications);
            }, txOptions)
          : targetDb.transaction(async (transaction) => {
              const tx = transaction as unknown as Db;
              return runInTx(tx, publications);
            }),
      );
      publishAccountingActivities(companyId, publications);
      return result;
    } catch (error) {
      if (!isAccountingRetryable(error)) throw error;
      if (attempt + 1 >= ACCOUNTING_TRANSACTION_ATTEMPTS) {
        const contention = new AccountingContentionError(error, attempt + 1);
        logger.warn({ companyId, sqlState: contention.code, attempts: contention.attempts, err: error },
          "Accounting transaction exhausted its serialization retries");
        throw contention;
      }
      await new Promise(resolve => setTimeout(resolve, accountingRetryDelayMs(attempt)));
    }
  }
}

export const ACCOUNTING_TRANSACTION_ATTEMPTS = 8;

const ACCOUNTING_RETRY_BASE_DELAY_MS = 10;
const ACCOUNTING_RETRY_MAX_DELAY_MS = 400;

export function accountingRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(ACCOUNTING_RETRY_MAX_DELAY_MS, ACCOUNTING_RETRY_BASE_DELAY_MS * 2 ** (attempt + 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

export const ACCOUNTING_CONTENTION_MESSAGE = "Paperclip could not save this run's budget or usage records because other "
  + "updates to the same run kept conflicting with them. Retry the run.";

export const ACCOUNTING_WRITE_CONTENTION_MESSAGE = "Paperclip could not save these budget or usage changes because other "
  + "updates to the same company kept conflicting with them. Try again.";

/** Bounded, SQL-free failure for exhausted serialization retries. `code`
 * keeps the SQLSTATE (40001 or 40P01) for retry classifiers and diagnostics;
 * the database error, with its statement text, stays only in `cause`. */
export class AccountingContentionError extends HttpError {
  readonly code: string;
  constructor(cause: unknown, readonly attempts: number) {
    super(503, ACCOUNTING_WRITE_CONTENTION_MESSAGE);
    this.name = "AccountingContentionError";
    this.code = accountingRetryCode(cause) ?? "40001";
    this.cause = cause;
  }
}

export function isAccountingContentionError(error: unknown): error is AccountingContentionError {
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    if (current instanceof AccountingContentionError) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function accountingRetryCode(error: unknown): string | null {
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    const row = current as { code?: string; cause?: unknown };
    if (row.code === "40001" || row.code === "40P01") return row.code;
    current = row.cause;
  }
  return null;
}

export function isAccountingRetryable(error: unknown): boolean {
  return accountingRetryCode(error) !== null;
}

/** Consistent operator reports must not wait for or delay accounting writers.
 * Reads see one committed snapshot; repairs still revalidate under the lock. */
export function withAccountingReadSnapshot<T>(db: Db, companyId: string, work: (tx: Db) => Promise<T>): Promise<T> {
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [company] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
    if (!company) throw notFound("Company not found");
    return work(tx);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** Database history is durable even when the live subscriber channel fails. */
export function publishAccountingActivities(companyId: string, publications: ActivityPublication[]) {
  for (const publication of publications) {
    try { publishActivity(publication); }
    catch (error) { logger.warn({ err: error, companyId }, "Accounting committed; live activity publication failed"); }
  }
}
