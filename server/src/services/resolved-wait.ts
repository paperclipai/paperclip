export interface WaitBlocker { id: string; companyId: string; status: string; source: "native" | "text"; }
export interface WaitFacts {
  companyId: string; issueId: string; blockedEpoch: string | null; ownerId: string | null;
  status: string; blockers: WaitBlocker[]; waitUntil: string | null;
  stopped: boolean; ownerInvokable: boolean; activeExecution: boolean;
  pendingApproval: boolean; pendingHumanInput: boolean; pendingFinalization: boolean;
  unresolvedEffects: boolean; gatesVerified: boolean; waitComplete: boolean;
}
// Candidate evaluator for the existing recovery service. No API calls or dispatch.
import { createHash } from 'node:crypto';
export function evaluateWait(f: WaitFacts, now: number) {
  const hold = (reason: string) => ({eligible:false as const, reason});
  if (!f || !Number.isFinite(now) || !Array.isArray(f.blockers) || f.blockers.some(b => !b || typeof b !== 'object')) return hold('invalid_facts');
  if (f.status !== 'blocked') return hold('not_blocked');
  if (!f.companyId || !f.issueId || !f.blockedEpoch || !f.ownerId) return hold('missing_identity_or_epoch');
  if (f.stopped || !f.ownerInvokable || f.activeExecution || f.pendingApproval || f.pendingHumanInput || f.pendingFinalization || f.unresolvedEffects) return hold('protected_wait');
  if (f.ownerInvokable !== true || f.gatesVerified !== true || f.waitComplete !== true) return hold('incomplete_evidence');
  if (f.blockers.some(b => b.companyId !== f.companyId || !b.id)) return hold('invalid_blocker_scope');
  if (f.blockers.some(b => !['done','cancelled'].includes(b.status))) return hold('unfinished_blocker');
  let due = null;
  if (f.waitUntil != null) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(f.waitUntil)) return hold('ambiguous_time');
    due = Date.parse(f.waitUntil);
    if (!Number.isFinite(due) || !Number.isFinite(now)) return hold('invalid_time');
    // Date.parse normalizes impossible dates such as February 30. Reject them.
    const [year, month, day] = f.waitUntil.slice(0,10).split('-').map(Number);
    const calendar = new Date(Date.UTC(year,month-1,day));
    if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month-1 || calendar.getUTCDate() !== day) return hold('invalid_time');
    if (due > now) return hold('future_time');
  }
  if (!f.blockers.length && due === null) return hold('no_executable_wait');
  // All-done native sets already use stock level-triggered admission.
  if (f.blockers.length && !f.blockers.some(b => b.status === 'cancelled' || b.source === 'text')) return hold('stock_native_done');
  const wait = { blockers: [...new Set(f.blockers.map(b=>b.id))].sort(), due };
  const key = createHash('sha256').update(JSON.stringify([f.companyId,f.issueId,f.blockedEpoch,f.ownerId,wait])).digest('hex');
  return {eligible:true as const, reason:'resolved_wait', key, ownerId:f.ownerId, issueId:f.issueId};
}
// Deliberately accepts only explicit current wait clauses. Never interpret arbitrary
// historical mentions or relative times as executable dependencies.
export function parseWait(text: string) {
  const blockers = new Set<string>(); let waitUntil: string | null = null; let found = false; let complete = true;
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^[-*]\s*/, '');
    const b = /^(?:blocked by|waiting for|wait for|wait on):\s*(.+)$/i.exec(line);
    const t = /^(?:wait until|resume after):\s*(.+)$/i.exec(line);
    if (b) {
      found = true;
      const clauseIds = b[1].match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? [];
      for (const id of clauseIds) blockers.add(id);
      const remainder = b[1].replace(/\b[A-Z][A-Z0-9]*-\d+\b/g,'').replace(/\b(?:and|done|cancelled|or)\b/gi,'').replace(/[\s,;.]/g,'');
      if (remainder || !clauseIds.length) complete = false;
    } else if (t) {
      found = true;
      if (waitUntil !== null) complete = false;
      waitUntil = t[1].trim();
    } else if (/\b(?:wait(?:ing)?|blocked|approval|credential|permission)\b/i.test(line)) complete = false;
  }
  return {blockerIdentifiers:[...blockers].sort(), waitUntil, complete:found && complete};
}
