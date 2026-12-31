import { and, eq, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { reserveRunBudget } from "../budget-reservations.js";
import { accountRunCost } from "../run-cost-accounting.js";

type BudgetReservationResult = Awaited<ReturnType<typeof reserveRunBudget>>;
type BudgetHooks = Parameters<typeof accountRunCost>[2];

export interface WarmPrestartedBudgetReservation {
  prestart: () => Promise<void>;
  consumeOrReserve: () => Promise<BudgetReservationResult>;
  releaseIfUnconsumed: (options?: { handedOff?: boolean }) => Promise<void>;
}

export function createWarmPrestartedBudgetReservation(input: {
  db: Db;
  companyId: string;
  runId: string;
  agentId: string;
  projectId: string | null;
  ledgerScope: Record<string, unknown>;
  nativeLeaseOwner?: string;
  eligible: boolean;
  budgetHooks?: BudgetHooks;
  measureBudgetReservation: <T>(work: () => Promise<T>) => Promise<T>;
  reserveImpl?: typeof reserveRunBudget;
  accountCostImpl?: typeof accountRunCost;
}): WarmPrestartedBudgetReservation {
  const reserve = input.reserveImpl ?? reserveRunBudget;
  const settleAccountCost = input.accountCostImpl ?? accountRunCost;
  let started = false;
  let consumed = false;
  let settledPromise: Promise<PromiseSettledResult<BudgetReservationResult>> | null = null;
  let settledResult: PromiseSettledResult<BudgetReservationResult> | null = null;

  const invokeReserve = () =>
    input.measureBudgetReservation(() =>
      reserve(
        input.db,
        input.companyId,
        input.runId,
        input.projectId,
        input.ledgerScope,
        input.nativeLeaseOwner,
        input.agentId,
      ),
    );

  return {
    async prestart(): Promise<void> {
      if (!input.eligible) return;
      if (!started) {
        started = true;
        settledPromise = invokeReserve().then(
          (value): PromiseSettledResult<BudgetReservationResult> => {
            const res = { status: "fulfilled" as const, value };
            settledResult = res;
            return res;
          },
          (reason: unknown): PromiseSettledResult<BudgetReservationResult> => {
            const res = { status: "rejected" as const, reason };
            settledResult = res;
            return res;
          },
        );
      }
      if (settledPromise) {
        await settledPromise;
      }
    },

    async consumeOrReserve(): Promise<BudgetReservationResult> {
      if (settledPromise) {
        const res = settledResult ?? (await settledPromise);
        consumed = true;
        if (res.status === "rejected") {
          throw res.reason;
        }
        return res.value;
      }
      consumed = true;
      return invokeReserve();
    },

    async releaseIfUnconsumed(options?: { handedOff?: boolean }): Promise<void> {
      if (!settledPromise || consumed) return;
      const res = settledResult ?? (await settledPromise);
      consumed = true;
      if (res.status !== "fulfilled" || res.value.reused || options?.handedOff) {
        return;
      }
      const updated = await input.db
        .update(heartbeatRuns)
        .set({
          costAccountingPending: true,
          usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || '{"accountingProviderWorkStarted":false}'::jsonb`,
        })
        .where(
          and(
            eq(heartbeatRuns.id, input.runId),
            isNull(heartbeatRuns.costAccountedAt),
          ),
        )
        .returning({ id: heartbeatRuns.id });
      if (updated.length > 0) {
        await settleAccountCost(input.db, input.runId, input.budgetHooks).catch((err: unknown) => {
          logger.warn(
            { err, runId: input.runId },
            "Undispatched prestarted reservation release remains pending",
          );
        });
      }
    },
  };
}
