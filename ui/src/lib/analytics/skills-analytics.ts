import { captureProductAnalyticsEvent } from "./product-analytics";

export type SkillsUiSurface =
  | "installed"
  | "discover"
  | "review"
  | "catalog"
  | "bundled"
  | "all"
  | "studio"
  | "sources";

export type SkillStudioTab = "skill" | "input" | "runs";

/**
 * Browser-only PostHog analytics for skills surface navigation and client-side
 * filtering. Event names are intentionally disjoint from server-owned
 * `PAPERCLIP_EVENTS` (`skill.*`) so PostHog never double-counts.
 *
 * Privacy: never sends search query text, private skill names, or file paths.
 */
export function trackSkillsSurfaceViewed(input: {
  surface: SkillsUiSurface;
  tab?: SkillStudioTab | "overview" | "files" | "versions" | "agents";
}): void {
  captureProductAnalyticsEvent("skills_surface.viewed", {
    surface: input.surface,
    ...(input.tab ? { tab: input.tab } : {}),
  });
}

export function trackSkillsStoreFiltered(input: {
  surface: SkillsUiSurface;
  hasQuery: boolean;
  hasCategoryFilter: boolean;
  sourceFilter: string;
  sort?: string;
}): void {
  captureProductAnalyticsEvent("skills_store.filtered", {
    surface: input.surface,
    has_query: input.hasQuery ? "true" : "false",
    has_category_filter: input.hasCategoryFilter ? "true" : "false",
    source_filter: input.sourceFilter,
    ...(input.sort ? { sort: input.sort } : {}),
  });
}
