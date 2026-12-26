import type { Scope, Claim, Decision } from './scoped-admission.js';
export type Phase = 'creation' | 'start';
export type TransactionPort<T> = {
  transaction: <R>(work: (tx: T) => Promise<R>) => Promise<R>;
  // Roll back only reservation writes on rejection, retaining the outer transaction.
  savepoint: <R>(tx: T, work: () => Promise<R>) => Promise<R>;
  // Lock company first. Both gates must use database time.
  company: (tx: T, scope: Scope, runId: string, phase: Phase) => Promise<Decision>;
  scoped: (tx: T, scope: Scope, runId: string, phase: Phase) => Promise<Claim>;
  // Same outer transaction: commit the hold atomically with claim rollback.
  hold: (tx: T, scope: Scope, deadline: number) => Promise<void>;
};
class Denied extends Error {
  deadline: number;
  constructor(deadline: number) { super('Automatic admission held'); this.deadline = deadline; }
}
export async function reserveTransactionalAdmission<T>(
  scope: Scope, runId: string, phase: Phase, port: TransactionPort<T>,
): Promise<Claim> {
  return port.transaction(async tx => {
    try {
      return await port.savepoint(tx, async () => {
        const company = await port.company(tx, scope, runId, phase);
        const scoped = await port.scoped(tx, scope, runId, phase);
        if (company.admitted && scoped.admitted) return scoped;
        const deadlines = [company, scoped].filter(d => !d.admitted).map(d => d.retryAt);
        if (deadlines.some(d => d === null || !Number.isFinite(d))) {
          throw new Error('Denied automatic admission requires a finite wake deadline');
        }
        throw new Denied(Math.max(...deadlines as number[]));
      });
    } catch (error) {
      if (!(error instanceof Denied)) throw error;
      await port.hold(tx, scope, error.deadline);
      return { admitted: false, retryAt: error.deadline, token: null };
    }
  });
}
