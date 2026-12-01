import type { Db } from "@paperclipai/db";
import { instanceSettings } from "@paperclipai/db";
import { eq } from "drizzle-orm";

/** The company skill that copies agent instructions from Slite into Paperclip. */
export const SLITE_INSTRUCTION_SYNC_SKILL_SLUG = "sync-agent-config-from-slite";

export function isSliteInstructionSyncSkill(slug: unknown): boolean {
  return typeof slug === "string" && slug.trim().toLowerCase() === SLITE_INSTRUCTION_SYNC_SKILL_SLUG;
}

/**
 * The sync runs only while Settings → Feature flags → Custom → Slite → Paperclip
 * instruction sync is on. Slite calls themselves are never gated here.
 */
export function sliteInstructionSyncEnabled(experimental: unknown): boolean {
  return Boolean(experimental && typeof experimental === "object"
    && (experimental as Record<string, unknown>).enableSliteInstructionSync === true);
}

export async function readSliteInstructionSyncEnabled(db: Pick<Db, "select">): Promise<boolean> {
  const [row] = await db.select({ experimental: instanceSettings.experimental }).from(instanceSettings)
    .where(eq(instanceSettings.singletonKey, "default"));
  return sliteInstructionSyncEnabled(row?.experimental);
}
