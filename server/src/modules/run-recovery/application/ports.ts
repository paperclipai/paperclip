import type { Diagnosis, QueuedRunFacts, RecoveryStep } from "../domain/diagnosis.js";

export type StuckQueuedRun = { companyId: string; runId: string; issueId: string | null };

export type QueuedRunContext = { agentId: string; issueId: string | null; facts: QueuedRunFacts };

/** Reads what a queued run is waiting on. Returns null once the run is no longer queued. */
export interface QueuedRunFactsReader {
  read(companyId: string, runId: string): Promise<QueuedRunContext | null>;
}

export interface RecoveryActions {
  /** Fences Dot assignments whose run ended or whose lease ran out. Returns how many it fenced. */
  fenceEndedAssignments(companyId: string, agentId: string): Promise<number>;
  /** Asks the dispatcher to look at the company's queue again. */
  pokeDispatch(companyId: string): Promise<void>;
  /** Writes the diagnosis where the board can see it. */
  record(input: { run: StuckQueuedRun; agentId: string; diagnosis: Diagnosis; step: RecoveryStep; message: string }): Promise<void>;
  /** Has this run already been escalated? Durable, so a restart does not escalate twice. */
  wasEscalated(companyId: string, runId: string): Promise<boolean>;
}

export interface Clock {
  now(): Date;
}
