import { forbidden } from "../errors.js";

/**
 * The per-agent Finance switch (permissions.canReadFinance). Anything other
 * than an explicit true is off, so no agent reads bank data unless the board
 * granted it. Mirrors canEmailOutsideCompany.
 */
export function agentMayReadFinance(permissions: unknown) {
  return typeof permissions === "object" && permissions !== null
    && (permissions as Record<string, unknown>).canReadFinance === true;
}

/** Only the board may change the switch. Agents, including CEO agents, cannot grant it to themselves or others. */
export function assertFinanceSwitchChange(existing: unknown, incoming: unknown, actorIsAgent: boolean) {
  if (!actorIsAgent || typeof incoming !== "object" || incoming === null) return;
  if (!Object.hasOwn(incoming, "canReadFinance")) return;
  if (agentMayReadFinance(incoming) !== agentMayReadFinance(existing))
    throw forbidden("Only the board can change whether an agent may read Finance");
}
