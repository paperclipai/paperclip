import { chatDeliveries } from "@paperclipai/db";
import { sql } from "drizzle-orm";

/** True for a delivery GitHub sent on its own, rather than a mention someone wrote to the agent. */
export const githubAutomaticEvent = sql<boolean | null>`${chatDeliveries.normalizedEvent} ?| array['githubAutomatic', 'githubIssue']`;
