import { z } from "zod";

const sidebarOrderedIdSchema = z.string().guid();

export const sidebarOrderPreferenceSchema = z.object({
  orderedIds: z.array(sidebarOrderedIdSchema),
  updatedAt: z.coerce.date().nullable(),
});

export const upsertSidebarOrderPreferenceSchema = z.object({
  orderedIds: z.array(sidebarOrderedIdSchema),
});

export type UpsertSidebarOrderPreference = z.infer<typeof upsertSidebarOrderPreferenceSchema>;

export const SIDEBAR_PIN_KEY_MAX_LENGTH = 512;
export const SIDEBAR_PINS_MAX = 1000;
export const SIDEBAR_PINNED_AGENTS_MAX = 9;

const AGENT_CHAT_PIN_KEY_PATTERN = /^agent-chat:([^:]+):(.+)$/;

export function parseAgentChatPinKey(key: string): { companyId: string; agentId: string } | null {
  const match = AGENT_CHAT_PIN_KEY_PATTERN.exec(key);
  if (!match) return null;
  return { companyId: match[1]!, agentId: match[2]! };
}

export function isAgentChatPinKey(key: string): boolean {
  return parseAgentChatPinKey(key) !== null;
}

export function pruneStaleAgentChatPins(
  pins: readonly string[],
  activeAgentIds: ReadonlySet<string>,
): string[] {
  return pins.filter((pin) => {
    const parsed = parseAgentChatPinKey(pin);
    return !parsed || activeAgentIds.has(parsed.agentId);
  });
}

export function countAgentChatPins(pins: readonly string[]): number {
  const seen = new Set<string>();
  for (const pin of pins) {
    if (isAgentChatPinKey(pin)) seen.add(pin);
  }
  return seen.size;
}

export function capAgentChatPins(
  pins: readonly string[],
  max: number = SIDEBAR_PINNED_AGENTS_MAX,
): string[] {
  const result: string[] = [];
  const seenAgentPins = new Set<string>();
  for (const pin of pins) {
    if (!isAgentChatPinKey(pin)) {
      result.push(pin);
      continue;
    }
    if (seenAgentPins.has(pin) || seenAgentPins.size >= max) continue;
    seenAgentPins.add(pin);
    result.push(pin);
  }
  return result;
}

const sidebarPinKeySchema = z.string().trim().min(1).max(SIDEBAR_PIN_KEY_MAX_LENGTH);

export const sidebarPinnedNavigationPreferenceSchema = z.object({
  pins: z.array(sidebarPinKeySchema).nullable(),
  updatedAt: z.coerce.date().nullable(),
});

export const upsertSidebarPinnedNavigationSchema = z.object({
  pins: z
    .array(sidebarPinKeySchema)
    .max(SIDEBAR_PINS_MAX)
    .refine(
      (pins) => countAgentChatPins(pins) <= SIDEBAR_PINNED_AGENTS_MAX,
      { message: `Cannot pin more than ${SIDEBAR_PINNED_AGENTS_MAX} agents` },
    ),
});

export type UpsertSidebarPinnedNavigation = z.infer<typeof upsertSidebarPinnedNavigationSchema>;

/**
 * A pin is either a company-relative route (`/apps`) or a record key that
 * names its company (`task:<companyId>:<id>`). A company's pins may only name
 * that company.
 */
export function isSidebarPinKeyForCompany(key: string, companyId: string): boolean {
  if (key.startsWith("/")) return !key.startsWith("//");
  const match = /^[a-z][a-z0-9-]*:([^:]+):.+$/.exec(key);
  return match !== null && match[1] === companyId;
}
