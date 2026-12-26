// company before each decision and again after savepoint rollback. The same tx is
// the stock db handle and the scoped-store handle; this module does not open a second one.
import { matchingOutage, type OutageSignal } from './matching-outage.js';
import type { Claim, Decision, Scope } from './scoped-admission.js';
import { reserveTransactionalAdmission, type Phase } from './transactional-admission.js';
import type { RunRef } from './call-site-admission.js';

export type StockSlot = { heldUntil?: Date | null; held?: boolean; release?: () => Promise<void> };
export type StockCompanyGate = {
  // Delete only this company's cached admission. Leave other companies and wake deadlines.
  invalidateCompany: (companyId: string) => void;
  isPersonWork?: (db: unknown, companyId: string, work: { issueId: string; sourceRunId: string | null }) => Promise<boolean>;
  isPersonOrigin?: (db: unknown, run: { id: string; companyId: string }) => Promise<boolean>;
  reserveCreation: (db: unknown, companyId: string, work: { issueId: string; sourceRunId: string | null }) => Promise<StockSlot>;
  reserveStart: (db: unknown, run: Omit<RunRef, 'agentId'>) => Promise<StockSlot>;
  peekWakeAt: (companyId: string) => number | null;
};
export type WakeRow = { companyId: string; agentId: string; wakeAt: number; wakeVersion: string };
export type ScopedStore<T> = {
  reserve: (tx: T, scope: Scope, runId: string, token: string, leaseMs: number, phase?: Phase) => Promise<Claim>;
  bindProbe?: (tx: T, scope: Scope, reservationId: string, token: string, runId: string) => Promise<boolean>;
  releaseProbe?: (tx: T, scope: Scope, token: string) => Promise<boolean>;
  hold: (tx: T, scope: Scope, deadline: number) => Promise<void>;
  openOutage: (tx: T, scope: Scope) => Promise<void>;
  closeOutage: (tx: T, scope: Scope, now: number) => Promise<void>;
  dueWakes: (tx: T, now: number) => Promise<WakeRow[]>;
};
export type ServingClaim = Claim & { releaseCompany: (() => Promise<void>) | null };
type Tx<T, R> = (work: (tx: T) => Promise<R>) => Promise<R>;

function finite(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('Denied automatic admission requires a finite wake deadline');
  }
  return value;
}

export async function stockCompanyDecision(
  gate: StockCompanyGate, db: unknown, scope: Scope, runId: string, phase: Phase,
  work: { issueId: string; sourceRunId: string | null },
  run?: RunRef,
): Promise<Decision & { release: (() => Promise<void>) | null }> {
  gate.invalidateCompany(scope.companyId);
  if (phase === 'creation') {
    const slot = await gate.reserveCreation(db, scope.companyId, work);
    if (slot.heldUntil == null) return { admitted: true, retryAt: null, release: slot.release ?? null };
    return { admitted: false, retryAt: finite(slot.heldUntil.getTime()), release: null };
  }
  const slot = await gate.reserveStart(db, run ?? { id: runId, companyId: scope.companyId });
  if (!slot.held) return { admitted: true, retryAt: null, release: slot.release ?? null };
  // Rejected starts schedule one company wake. Creation holds do not, so do not read it here.
  return { admitted: false, retryAt: finite(gate.peekWakeAt(scope.companyId)), release: null };
}

const admittedNow = (): ServingClaim => ({ admitted: true, retryAt: null, token: null, releaseCompany: null });

export async function reserveServingAdmission<T>(args: {
  scope: Scope; runId: string; phase: Phase; run?: RunRef;
  work: { issueId: string; sourceRunId: string | null };
  personOrigin?: boolean; gate: StockCompanyGate; store: ScopedStore<T>;
  token: string; leaseMs: number;
  transaction: <R>(work: (tx: T) => Promise<R>) => Promise<R>;
  savepoint: <R>(tx: T, work: () => Promise<R>) => Promise<R>;
}): Promise<ServingClaim> {
  if (args.personOrigin) return admittedNow();
  return args.transaction(async tx => {
    if (args.phase === 'start' && args.gate.isPersonOrigin && await args.gate.isPersonOrigin(tx, { id: args.runId, companyId: args.scope.companyId })) {
      return admittedNow();
    }
    if (args.phase === 'creation' && args.gate.isPersonWork && await args.gate.isPersonWork(tx, args.scope.companyId, args.work)) {
      return admittedNow();
    }
    let releaseCompany: (() => Promise<void>) | null = null;
    // Stock callbacks capture their db argument. Route them through the active
    // transaction so release never queries a committed admission transaction.
    let activeDb: unknown = tx;
    const companyDb = new Proxy({}, {
      get(_target, property) {
        const value = Reflect.get(activeDb as object, property);
        return typeof value === 'function' ? value.bind(activeDb) : value;
      },
    });
    const claim = await reserveTransactionalAdmission<T>(args.scope, args.runId, args.phase, {
      transaction: async work => work(tx),
      savepoint: async (inner, work) => {
        try { return await args.savepoint(inner, work); }
        finally { args.gate.invalidateCompany(args.scope.companyId); }
      },
      company: async () => {
        const decision = await stockCompanyDecision(args.gate, companyDb, args.scope, args.runId, args.phase, args.work, args.run);
        releaseCompany = decision.release;
        return { admitted: decision.admitted, retryAt: decision.retryAt };
      },
      scoped: async () => args.store.reserve(tx, args.scope, args.runId, args.token, args.leaseMs, args.phase),
      hold: async (_tx, scope, deadline) => args.store.hold(tx, scope, deadline),
    });
    if (!claim.admitted) releaseCompany = null;
    const release = releaseCompany as (() => Promise<void>) | null;
    let releasing: Promise<void> | null = null;
    const releaseFresh = release ? () => {
      if (!releasing) {
        releasing = args.transaction(async releaseTx => {
          activeDb = releaseTx;
          await release();
        }).catch(error => { releasing = null; throw error; });
      }
      return releasing;
    } : null;
    return { ...claim, releaseCompany: releaseFresh };
  });
}

export async function armMatchingOutage<T>(args: {
  rows: OutageSignal[]; scope: Scope; now: number; windowMs: number;
  transaction: Tx<T, void>; store: Pick<ScopedStore<T>, 'openOutage'>;
}): Promise<{ failureKey: string; runIds: [string, string] } | null> {
  const match = matchingOutage(args.rows, args.scope.companyId, args.scope.agentId, args.now, args.windowMs);
  if (!match) return null;
  await args.transaction(async tx => { await args.store.openOutage(tx, args.scope); });
  return match;
}

export async function resumeAfterOwnAgentSuccess<T>(args: {
  scope: Scope; now: number;
  transaction: <R>(work: (tx: T) => Promise<R>) => Promise<R>;
  store: Pick<ScopedStore<T>, 'closeOutage' | 'dueWakes'>;
  refreshCompany: (tx: T, companyId: string) => Promise<{ state: string }>;
}): Promise<{ state: string; due: WakeRow[] }> {
  return args.transaction(async tx => {
    await args.store.closeOutage(tx, args.scope, args.now);
    const company = await args.refreshCompany(tx, args.scope.companyId);
    const due = (await args.store.dueWakes(tx, args.now)).filter(row =>
      row.companyId === args.scope.companyId && row.agentId === args.scope.agentId);
    return { state: company.state, due };
  });
}
