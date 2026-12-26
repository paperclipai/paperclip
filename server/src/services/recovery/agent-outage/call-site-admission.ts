// Creation site keeps its heldUntil/release branches and passes the assignee plus
// the recovery action id, because the new run id does not exist until wake succeeds.
// Start site keeps its held/release branches. The queued run already carries the agent.
import { reserveServingAdmission, type ScopedStore, type StockCompanyGate } from './serving-admission.js';

type Work = { issueId: string; sourceRunId: string | null };
export type RunRef = { id: string; companyId: string; agentId: string;
  retryOfRunId?: string | null; scheduledRetryReason?: string | null;
  contextSnapshot?: Record<string, unknown> | null };
export type CreationSlot<T = unknown> = { heldUntil: Date | null; release: () => Promise<void>;
  requiresBinding: boolean; bindRun?: (runId: string, tx?: T) => Promise<void> };
export type StartSlot = { held: boolean; release: () => Promise<void> };
const noop = async () => {};

export function createCallSiteReservations<T>(deps: {
  gate: StockCompanyGate;
  store: ScopedStore<T>;
  // The db argument is the handle the call site already holds. One transaction uses it.
  transaction: <R>(db: unknown, work: (tx: T) => Promise<R>) => Promise<R>;
  savepoint: <R>(tx: T, work: () => Promise<R>) => Promise<R>;
  token: () => string;
  leaseMs: number;
}) {
  async function reserve(
    db: unknown, phase: 'creation' | 'start', companyId: string, agentId: string,
    runId: string, work: Work, personOrigin: boolean, run?: RunRef,
  ) {
    if (!agentId) throw new Error('Automatic admission requires the assigned agent');
    if (!runId) throw new Error('Automatic admission requires a reservation id');
    return reserveServingAdmission({
      scope: { companyId, agentId }, runId, phase, work, personOrigin, run,
      gate: deps.gate, store: deps.store, token: deps.token(), leaseMs: deps.leaseMs,
      transaction: workFn => deps.transaction(db, workFn),
      savepoint: deps.savepoint,
    });
  }
  return {
    async reserveAutomaticRunCreation(
      db: unknown, companyId: string, work: Work, agentId: string, reservationId: string,
    ): Promise<CreationSlot<T>> {
      const claim = await reserve(db, 'creation', companyId, agentId, reservationId, work, false);
      if (!claim.admitted) return { heldUntil: new Date(claim.retryAt as number), release: noop, requiresBinding: false };
      const scope = { companyId, agentId };
      const release = async () => {
        // Keep company-before-agent lock order and compare the original owner token.
        await (claim.releaseCompany ?? noop)();
        if (claim.token) {
          if (!deps.store.releaseProbe) throw new Error('Missing durable probe release');
          await deps.transaction(db, tx => deps.store.releaseProbe!(tx, scope, claim.token!));
        }
      };
      const bindRun = async (runId: string, tx?: T) => {
        if (!runId) throw new Error('Created run id required');
        if (!claim.token) return;
        if (!deps.store.bindProbe) throw new Error('Missing durable probe binding');
        const bind = (handle: T) => deps.store.bindProbe!(handle, scope, reservationId, claim.token!, runId);
        const bound = tx === undefined ? await deps.transaction(db, bind) : await bind(tx);
        if (!bound) throw new Error('Probe ownership expired or changed before binding');
      };
      // Caller binds before queue publication; failed creation invokes release.
      return { heldUntil: null, release, bindRun, requiresBinding: claim.token !== null };
    },
    async reserveAutomaticRunStart(
      db: unknown, run: RunRef, options: { personOrigin?: boolean } = {},
    ): Promise<StartSlot> {
      const claim = await reserve(
        db, 'start', run.companyId, run.agentId, run.id,
        { issueId: '', sourceRunId: null }, options.personOrigin === true, run,
      );
      if (!claim.admitted) return { held: true, release: noop };
      return { held: false, release: async () => {
        await (claim.releaseCompany ?? noop)();
        if (claim.token) {
          if (!deps.store.releaseProbe) throw new Error('Missing durable probe release');
          await deps.transaction(db, tx => deps.store.releaseProbe!(
            tx, { companyId: run.companyId, agentId: run.agentId }, claim.token!,
          ));
        }
      } };
    },
  };
}
