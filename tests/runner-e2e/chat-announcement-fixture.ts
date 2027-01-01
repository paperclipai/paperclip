import type { AnnouncementManifest } from "../../packages/shared/src/announcements.js";
import {
  DEFAULT_RUNNER_E2E_HISTORY_ORIGIN,
  normalizeRunnerE2EHistoryBaseUrl,
  resolveConfiguredRunnerE2EHistoryBaseUrl,
} from "./history-origin.js";

// Public synthetic content, served through the normal HTTPS announcement feed.
// Publishing is an explicit staging operation; this module never uploads it.
export const CHAT_ANNOUNCEMENT_SCENARIO = "navigation-preferences.dismiss-announcement";
export const CHAT_ANNOUNCEMENT_STAGING_NAME = "chat-dismissal-eval-20261103-02e2ff4a9469";
export const CHAT_ANNOUNCEMENT_HOST_PREFIX = "storybook/branches/codex-announcements";

export function buildChatAnnouncementFeedUrl(origin: string): string {
  return `${normalizeRunnerE2EHistoryBaseUrl(origin)}/${CHAT_ANNOUNCEMENT_HOST_PREFIX}/announcements/staging/${CHAT_ANNOUNCEMENT_STAGING_NAME}/v1/current.json`;
}

/**
 * Resolve the public staging announcement feed URL for live evaluation.
 * Requires an explicitly configured HTTPS origin so live runs fail loudly
 * instead of silently fetching an unreachable RFC 2606 placeholder host.
 */
export function resolveChatAnnouncementFeedUrl(env: NodeJS.ProcessEnv = process.env): string {
  const origin = resolveConfiguredRunnerE2EHistoryBaseUrl(env);
  if (!origin) {
    throw new Error(
      `History origin is required for ${CHAT_ANNOUNCEMENT_SCENARIO} (set PAPERCLIP_EVALS_HISTORY_ORIGIN or RUNNER_E2E_HISTORY_PUBLIC_BASE_URL).`,
    );
  }
  return buildChatAnnouncementFeedUrl(origin);
}

/** Synthetic RFC 2606 feed URL for offline unit tests only. */
export const CHAT_ANNOUNCEMENT_FEED_URL = buildChatAnnouncementFeedUrl(DEFAULT_RUNNER_E2E_HISTORY_ORIGIN);
export const CHAT_ANNOUNCEMENT_MANIFEST = {
  schemaVersion: 1,
  announcement: {
    id: "chat-dismissal-eval-20261103-v1",
    eyebrow: "Evaluation staging notice",
    title: "Your next idea starts here",
    description: "This synthetic staging notice is used only to verify personal announcement dismissal in an isolated evaluation instance.",
    primaryAction: { kind: "route", label: "Explore your projects", path: "/projects" },
  },
} as const satisfies AnnouncementManifest;
