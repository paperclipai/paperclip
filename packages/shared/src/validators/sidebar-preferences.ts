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

const sidebarPinKeySchema = z.string().trim().min(1).max(SIDEBAR_PIN_KEY_MAX_LENGTH);

export const sidebarPinnedNavigationPreferenceSchema = z.object({
  pins: z.array(sidebarPinKeySchema).nullable(),
  updatedAt: z.coerce.date().nullable(),
});

export const upsertSidebarPinnedNavigationSchema = z.object({
  pins: z.array(sidebarPinKeySchema).max(SIDEBAR_PINS_MAX),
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
