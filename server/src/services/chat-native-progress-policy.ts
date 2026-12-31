import { and, eq, inArray, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { slackNativeProgressPolicy } from "./chat-channels/slack/native-progress.js";
import { teamsNativeProgressPolicy } from "./chat-channels/microsoft-teams/native-progress.js";
import { discordNativeProgressPolicy } from "./chat-channels/discord/native-progress.js";

export const NATIVE_PUBLIC_PROGRESS_PHASE = "public";

export function isNativePublicProgressKey(idempotencyKey: string | null | undefined): boolean {
  return typeof idempotencyKey === "string" && idempotencyKey.includes(`:native:${NATIVE_PUBLIC_PROGRESS_PHASE}:`);
}

export type NativeProgressBase = { createdAt: Date; state: string; redactedError: string | null };
export type NativeProgressHistory = { createdAt: Date; publishedAt: Date | null; state: string; idempotencyKey?: string };
export type NativeProgressPolicy = {
  latestPublicNote?: (db: Pick<Db, "select">, scope: { companyId: string; runId: string }, signal?: AbortSignal) => Promise<{ seq: number; text: string } | null>;
  acceptsBase: (base: NativeProgressBase, hasPublicNote: boolean) => boolean;
  nextDelivery: (input: { base: NativeProgressBase; previous: NativeProgressHistory[]; eventCreatedAt: Date; now: number; hasPublicNote: boolean }) => { ready: boolean; dueAt?: number };
};

const defaultPolicy: NativeProgressPolicy = {
  acceptsBase: base => ["pending", "retry", "streaming", "published"].includes(base.state),
  nextDelivery: ({ base, previous, eventCreatedAt }) => ({
    ready: eventCreatedAt.getTime() - Math.max(base.createdAt.getTime(), ...previous.map(row => row.createdAt.getTime())) >= 20_000,
  }),
};

export function nativeChatProgressPolicy(provider: string): NativeProgressPolicy {
  if (provider === "slack") return slackNativeProgressPolicy;
  if (provider === "microsoft-teams") return teamsNativeProgressPolicy;
  if (provider === "discord") return discordNativeProgressPolicy;
  return defaultPolicy;
}

export function nativeProgressBaseEligible(provider: SQLWrapper, base: { state: SQLWrapper; redactedError: SQLWrapper }) {
  return or(
    inArray(base.state, ["pending", "retry", "streaming", "published"]),
    and(eq(provider, "slack"), slackNativeProgressPolicy.additionalBaseEligibility(base)),
    and(eq(provider, "microsoft-teams"), teamsNativeProgressPolicy.additionalBaseEligibility(base)),
    and(eq(provider, "discord"), discordNativeProgressPolicy.additionalBaseEligibility(base)),
  );
}

export function nativeProgressEventEligible(provider: SQLWrapper, eventCreatedAt: SQLWrapper, baseCreatedAt: SQLWrapper) {
  return or(
    inArray(provider, ["slack", "microsoft-teams", "discord"]),
    and(notInArray(provider, ["slack", "microsoft-teams", "discord"]), sql`${eventCreatedAt} >= ${baseCreatedAt} + interval '20 seconds'`),
  );
}
