export type Scope = { companyId: string; agentId: string };
export type Decision = { admitted: boolean; retryAt: number | null };
export type Claim = Decision & { token: string | null };
export type AdmissionDependencies = {
  reserveScope: (scope: Scope, runId: string, phase: 'creation' | 'start') => Promise<Claim>;
  releaseScope: (scope: Scope, token: string) => Promise<void>;
  reserveCompany: () => Promise<Decision>;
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
  if (deadlines.some(d => d === null || !Number.isFinite(d))) {
    throw new Error('Denied automatic admission requires a finite wake deadline');
  }
  const retryAt = Math.max(...deadlines as number[]);
  await deps.hold(scope, retryAt);
  return { admitted: false, retryAt, token: null };
}
