import type { Db } from "@paperclipai/db";
import { createPostgresEvidenceReader, createPostgresTaskContractStore } from "./adapters/postgres.js";
import { probeUrl } from "./adapters/url-probe.js";
import {
  createCheckCompletion,
  createGetContractView,
  createReviewReceipt,
  createSubmitReceipt,
  createUpsertContract,
  type ActorKind,
} from "./application/use-cases.js";

const systemClock = { now: () => new Date() };

/**
 * Composes the task contract module: contracts, completion receipts and the
 * done gate. Routes call the commands; `services/issues.ts` calls
 * `checkTaskCompletion` inside its update transaction.
 */
export function createTaskContracts(db: Db, options: { probe?: typeof probeUrl } = {}) {
  const store = createPostgresTaskContractStore(db);
  const evidence = createPostgresEvidenceReader(db, options.probe);
  return {
    getView: createGetContractView({ store }),
    upsert: createUpsertContract({ store, clock: systemClock }),
    submitReceipt: createSubmitReceipt({ store, evidence, clock: systemClock }),
    reviewReceipt: createReviewReceipt({ store, clock: systemClock }),
  };
}

export type TaskContracts = ReturnType<typeof createTaskContracts>;

/**
 * The done gate. Pass the issue update transaction as `db` so the read sees
 * the same snapshot as the status change.
 */
export function checkTaskCompletion(db: Db, input: { companyId: string; issueId: string; actor: { kind: ActorKind } }) {
  return createCheckCompletion({ store: createPostgresTaskContractStore(db) })(input.companyId, input.issueId, input.actor);
}

export { TaskContractApplicationError, type TaskContractErrorCode, type ActorKind } from "./application/use-cases.js";
export type { CompletionGate, CompletionGateCode, DeadlineState } from "./domain/policy.js";
export { deadlineState, remainingRetries } from "./domain/policy.js";
