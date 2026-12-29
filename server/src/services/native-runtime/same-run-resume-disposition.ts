export const SAME_RUN_RESUME_DISPOSITION = "same_run_resume";

/** A same-run resume claim moves the coordinator's recovery evidence into its
 * latest recovery history entry and clears the failure detail. This returns
 * that evidence, without the fields the claim did not have. */
export function sameRunResumeClaimEvidence(history: unknown): Record<string, unknown> {
  const latest: unknown = Array.isArray(history) ? history.at(-1) : null;
  if (!latest || typeof latest !== "object") return {};
  const entry = latest as Record<string, unknown>;
  if (entry.disposition !== SAME_RUN_RESUME_DISPOSITION) return {};
  const evidence = entry.evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return {};
  return Object.fromEntries(Object.entries(evidence).filter(([, value]) => value !== null && value !== undefined));
}
