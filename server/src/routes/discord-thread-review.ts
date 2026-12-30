import { z } from "zod";

const agentId = z.string().uuid();
const reader = z.literal("discord_thread");

export const discordThreadReviewSchema = z.union([
  z.object({ agentId, allow: reader }).strict(),
  z.object({ agentId, check: reader }).strict(),
  z.object({
    agentId, withdraw: reader, endpointId: z.string().uuid(),
    catalogEntryId: z.string().uuid(), versionHash: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
]);
