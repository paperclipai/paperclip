import { forbidden } from "../errors.js";

/**
 * Veto's own email domains. Paperclip has no company-domain setting yet, so
 * this list decides which recipients count as inside the company. Only exact
 * domains match; a subdomain or look-alike counts as outside.
 */
export const COMPANY_EMAIL_DOMAINS: readonly string[] = ["tryveto.com", "vetodefense.com"];

function bareAddress(value: string) {
  return (value.match(/<([^>]+)>/)?.[1] ?? value).trim().toLowerCase();
}

export function isCompanyEmailAddress(value: string) {
  const address = bareAddress(value);
  const at = address.lastIndexOf("@");
  return at > 0 && COMPANY_EMAIL_DOMAINS.includes(address.slice(at + 1));
}

/** Recipients outside the company, deduplicated and lowercased. */
export function outsideCompanyRecipients(values: Array<string | null | undefined>) {
  return [...new Set(values.filter((value): value is string => Boolean(value?.trim()))
    .filter((value) => !isCompanyEmailAddress(value)).map(bareAddress))];
}

/** The per-agent switch. Anything other than an explicit true is off. */
export function agentMayEmailOutsideCompany(permissions: unknown) {
  return typeof permissions === "object" && permissions !== null
    && (permissions as Record<string, unknown>).canEmailOutsideCompany === true;
}

/** Only the board may change the switch. Agents, including CEO agents, cannot grant it to themselves or others. */
export function assertOutsideEmailSwitchChange(existing: unknown, incoming: unknown, actorIsAgent: boolean) {
  if (!actorIsAgent || typeof incoming !== "object" || incoming === null) return;
  if (!Object.hasOwn(incoming, "canEmailOutsideCompany")) return;
  if (agentMayEmailOutsideCompany(incoming) !== agentMayEmailOutsideCompany(existing))
    throw forbidden("Only the board can change whether an agent may email people outside the company");
}
