import { redactProviderDiagnostic } from "./drivers/diagnostic-redaction.js";

export interface SessionConsumptionFailureCause {
  reason: string;
  causeMessage: string;
}

const sessionConsumptionFailures = new WeakMap<object, SessionConsumptionFailureCause>();

function sanitizeConsumptionCause(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactProviderDiagnostic(raw).replaceAll(/[\r\n]+/g, " ").trim().slice(0, 1_000);
}

/**
 * Records the initiating event-consumption failure on a session instance so
 * subsequent cancellation/close cleanup can preserve it without changing public
 * `NativeSession.cancel` / `NativeSession.close` parameter contracts.
 */
export function recordSessionConsumptionFailureCause(
  session: object,
  reason: string,
  error: unknown,
): void {
  if (error === undefined) return;
  const causeMessage = sanitizeConsumptionCause(error);
  sessionConsumptionFailures.set(session, { reason, causeMessage });
}

export function readSessionConsumptionFailureCause(
  session: object,
): SessionConsumptionFailureCause | undefined {
  return sessionConsumptionFailures.get(session);
}

export function forwardSessionConsumptionFailureCause(
  from: object,
  to: object | null | undefined,
): void {
  if (!to || typeof to !== "object") return;
  const recorded = sessionConsumptionFailures.get(from);
  if (recorded !== undefined) {
    sessionConsumptionFailures.set(to, recorded);
  }
}
