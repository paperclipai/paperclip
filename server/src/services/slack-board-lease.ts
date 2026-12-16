import { randomUUID } from "node:crypto";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { chatEndpointLeases, type Db } from "@paperclipai/db";
import { preparedStatement } from "./prepared-statements.js";

const claimSlackBoardLeaseStatement = preparedStatement((db) => {
  const expiresAt = sql`now() + interval '90 seconds'`;
  return db
    .insert(chatEndpointLeases)
    .values({
      companyId: sql.placeholder("companyId"),
      endpointId: sql.placeholder("endpointId"),
      leaseKey: sql.placeholder("leaseKey"),
      token: sql.placeholder("token"),
      expiresAt,
    })
    .onConflictDoUpdate({
      target: [chatEndpointLeases.endpointId, chatEndpointLeases.leaseKey],
      set: { token: sql`${sql.placeholder("token")}`, expiresAt, updatedAt: sql`now()` },
      setWhere: and(
        eq(chatEndpointLeases.companyId, sql.placeholder("companyId")),
        lte(chatEndpointLeases.expiresAt, sql`now()`),
      ),
    })
    .returning({ id: chatEndpointLeases.id })
    .prepare("chat_slack_board_lease_claim");
});

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const TTL_SECONDS = 90;

export class SlackBoardLeaseLost extends Error {
  constructor() {
    super("Slack Board dispatch ownership was lost");
  }
}

/** Serialize one durable Board action without reserving a database connection
 * during scheduler/provider I/O. Renewal and fenced commits use the existing
 * endpoint-lease table; the action's stable wake key handles uncertain delivery. */
export async function withSlackBoardLease<T>(
  db: Db,
  scope: {
    companyId: string;
    endpointId: string;
    actionId: string;
  },
  fetchImpl: typeof fetch,
  operation: (lease: {
    fetch: typeof fetch;
    commit<R>(write: (tx: Transaction) => Promise<R>): Promise<R>;
  }) => Promise<T>,
): Promise<T | undefined> {
  const token = randomUUID();
  const leaseKey = `slack-board-work:${scope.actionId}`;
  const expiresAt = sql`now() + interval '90 seconds'`;
  const [claimed] = await claimSlackBoardLeaseStatement(db).execute({
    companyId: scope.companyId,
    endpointId: scope.endpointId,
    leaseKey,
    token,
  });
  if (!claimed) return;

  const controller = new AbortController();
  let lost = false;
  const ownership = and(
    eq(chatEndpointLeases.id, claimed.id),
    eq(chatEndpointLeases.companyId, scope.companyId),
    eq(chatEndpointLeases.token, token),
    gt(chatEndpointLeases.expiresAt, sql`now()`),
  );
  const renew = async (writer: Db | Transaction = db) => {
    if (lost) throw new SlackBoardLeaseLost();
    try {
      const rows = await writer
        .update(chatEndpointLeases)
        .set({ expiresAt, updatedAt: sql`now()` })
        .where(ownership)
        .returning({ id: chatEndpointLeases.id });
      if (!rows.length) throw new SlackBoardLeaseLost();
    } catch {
      lost = true;
      controller.abort();
      throw new SlackBoardLeaseLost();
    }
  };
  let renewal: Promise<void> | undefined;
  const timer = setInterval(
    () => {
      if (renewal) return;
      renewal = renew()
        .catch(() => {})
        .finally(() => {
          renewal = undefined;
        });
    },
    (TTL_SECONDS * 1000) / 3,
  );
  timer.unref?.();
  try {
    return await operation({
      fetch: (async (input, init) => {
        await renew();
        const signal =
          init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const response = await fetchImpl(input, {
          ...init,
          signal: signal
            ? AbortSignal.any([signal, controller.signal])
            : controller.signal,
        });
        await renew();
        return response;
      }) as typeof fetch,
      commit: (write) =>
        db.transaction(async (tx) => {
          // Updating the lease locks it until the short receipt transaction ends.
          await renew(tx);
          return write(tx);
        }),
    });
  } finally {
    clearInterval(timer);
    await renewal;
    await db
      .delete(chatEndpointLeases)
      .where(
        and(
          eq(chatEndpointLeases.id, claimed.id),
          eq(chatEndpointLeases.token, token),
        ),
      );
  }
}
