export type Scope = { companyId: string; agentId: string };
export type Decision = { admitted: boolean; retryAt: number | null };
export type Claim = Decision & { token: string | null };
export type AdmissionDependencies = {
  // Must atomically claim the durable scoped probe, using database time.
  // token is unique per reservation; release must compare that token.
  reserveScope: (scope: Scope, runId: string, phase: 'creation' | 'start') => Promise<Claim>;
  releaseScope: (scope: Scope, token: string) => Promise<void>;
  // Evaluates the existing company restriction without consuming a reservation.
  // Serving integration must reserve both gates atomically or roll back both claims.
  reserveCompany: () => Promise<Decision>;
  // Must persist/rearm the combined deadline, including after process restart.
  hold: (scope: Scope, retryAt: number) => Promise<void>;
};

export async function reserveScopedAdmission(
  scope: Scope, runId: string, phase: 'creation' | 'start', deps: AdmissionDependencies,
): Promise<Claim> {
  const scoped = await deps.reserveScope(scope, runId, phase);
  let company: Decision;
  try { company = await deps.reserveCompany(); }
  catch (error) {
    if (scoped.token) await deps.releaseScope(scope, scoped.token);
    throw error;
  }
  if (scoped.admitted && company.admitted) return scoped;
  if (scoped.token) await deps.releaseScope(scope, scoped.token);
  const deadlines = [scoped, company].filter(d => !d.admitted).map(d => d.retryAt);
  // A hold without a finite deadline is a contract defect, never permission to start.
  if (deadlines.some(d => d === null || !Number.isFinite(d))) {
    throw new Error('Denied automatic admission requires a finite wake deadline');
  }
  const retryAt = Math.max(...deadlines as number[]);
  await deps.hold(scope, retryAt);
  return { admitted: false, retryAt, token: null };
}
