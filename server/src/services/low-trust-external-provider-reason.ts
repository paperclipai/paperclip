/**
 * Setup refuses a low-trust run whose agent executes on an external provider
 * (Dot, Grok Bot, Duet, Muse or a provider API placement). Paperclip cannot
 * place that provider in a sandbox or an isolated workspace, so no instance
 * setting can satisfy the run; the owner must change the trust preset or the
 * assignee.
 */
export const LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE = "low_trust_external_provider_unsupported";
