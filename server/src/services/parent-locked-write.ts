import { eq, is } from "drizzle-orm";
import { PgTransaction, type AnyPgColumn, type PgTable } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { isTransientLockContention } from "./transient-lock-contention.js";

/** A row that a write's foreign key share-locks. */
export type ParentRow = { table: PgTable & { id: AnyPgColumn }; id: string };

type ParentLockedWriteDb = Pick<Db, "transaction">;

const PARENT_LOCKED_WRITE_ATTEMPTS = 8;

/**
 * Lists the distinct non-null parent ids of one table, sorted, as parent rows.
 */
export function parentRows(table: ParentRow["table"], ids: ReadonlyArray<string | null | undefined>): ParentRow[] {
  return [...new Set(ids.filter((id): id is string => Boolean(id)))].sort().map(id => ({ table, id }));
}

async function lockParent(tx: Db, parent: ParentRow, noWait: boolean) {
  await tx.select({ id: parent.table.id }).from(parent.table as PgTable).where(eq(parent.table.id, parent.id))
    .for("key share", noWait ? { noWait: true } : undefined);
}

// An insert takes foreign-key share locks on its parent rows one at a time.
// A concurrent writer that holds one of those rows FOR UPDATE and then asks
// for another that the insert already share-locked makes Postgres abort one
// side with a deadlock (40P01). Runner authorization does exactly that: it
// locks the run row and then the actor agent row FOR UPDATE before every
// runner API mutation, so a burst of parallel mutations from one run can
// re-form the cycle on each plain retry.
//
// A retry first waits for one parent row while holding no lock, and then
// takes the other parent locks with NOWAIT. A transaction that waits while
// holding no row lock cannot be part of a lock cycle, and a NOWAIT lock never
// waits, so the retried write never becomes a deadlock victim. When a NOWAIT
// lock is busy, the next attempt waits for that row first.
async function writeWithParentLocks<T>(
  db: ParentLockedWriteDb,
  parents: readonly ParentRow[],
  write: (runner: Db) => Promise<T>,
  firstError: unknown,
): Promise<T> {
  let lastError = firstError;
  let waitFirst = 0;
  for (let attempt = 1; attempt <= PARENT_LOCKED_WRITE_ATTEMPTS; attempt += 1) {
    // The index of the parent being locked when the attempt failed, or -1.
    const progress = { locking: -1 };
    try {
      return await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const order = [waitFirst, ...parents.keys()].filter((index, position, all) =>
          index < parents.length && all.indexOf(index) === position);
        for (const [position, index] of order.entries()) {
          progress.locking = index;
          await lockParent(tx, parents[index]!, position > 0);
        }
        progress.locking = -1;
        return write(tx);
      });
    } catch (error) {
      if (!isTransientLockContention(error)) throw error;
      lastError = error;
      if (progress.locking >= 0) {
        waitFirst = progress.locking;
      } else {
        await new Promise(resolve => setTimeout(resolve, 25 * attempt + Math.floor(Math.random() * 25)));
      }
    }
  }
  throw lastError;
}

/**
 * Runs a write that the caller owns and retries it under parent row locks when
 * it loses lock contention. The first attempt runs unchanged: as one
 * statement, or in its own transaction when `needsTransaction` is set. A
 * failed attempt rolled back completely, so `write` must be safe to run again.
 * Inside a caller's transaction the write runs once, because a lost lock
 * aborts that whole transaction and only its owner can retry it.
 */
export async function writeOwnedWithParentLocks<T>(
  db: ParentLockedWriteDb,
  parents: readonly ParentRow[],
  write: (runner: Db) => Promise<T>,
  options: { needsTransaction?: boolean } = {},
): Promise<T> {
  if (is(db, PgTransaction)) return write(db as unknown as Db);
  try {
    return options.needsTransaction
      ? await db.transaction(async (tx) => write(tx as unknown as Db))
      : await write(db as unknown as Db);
  } catch (error) {
    if (!isTransientLockContention(error)) throw error;
    return writeWithParentLocks(db, parents, write, error);
  }
}
