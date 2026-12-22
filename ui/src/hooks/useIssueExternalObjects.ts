import { useCallback, useMemo } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useQueryView } from "../components/QueryView";
import type {
  ExternalObjectMention,
  ExternalObjectMentionGroup,
  ExternalObjectSummary,
} from "@paperclipai/shared";
import { externalObjectsApi } from "../api/externalObjects";
import { queryKeys } from "../lib/queryKeys";
import { normalizeExternalObjectHref } from "../lib/external-object-href";
import type { MarkdownExternalReferenceMap } from "../components/MarkdownBody";
import type { ExternalObjectPillData } from "../components/ExternalObjectPill";
import { instanceSettingsApi } from "../api/instanceSettings";

export const EXTERNAL_OBJECT_SUMMARY_BATCH_SIZE = 500;
const EXTERNAL_OBJECT_SUMMARY_STALE_MS = 60_000;
export const EXTERNAL_OBJECT_SUMMARY_CACHE_MAX_ENTRIES = 1_000;

interface CachedExternalObjectSummaryEntry {
  summary: ExternalObjectSummary | null;
  fetchedAt: number;
}

interface CompanyExternalObjectSummaryCache {
  entries: Map<string, CachedExternalObjectSummaryEntry>;
  inFlight: Map<string, Promise<ExternalObjectSummary | null>>;
  generation: number;
}

interface QueryClientExternalObjectSummaryCache {
  byCompany: Map<string, CompanyExternalObjectSummaryCache>;
  subscribed: boolean;
}

const externalObjectSummaryCacheByClient = new WeakMap<
  QueryClient,
  QueryClientExternalObjectSummaryCache
>();

function pruneCompanySummaryCache(
  companyCache: CompanyExternalObjectSummaryCache,
  now: number,
) {
  for (const [issueId, entry] of companyCache.entries) {
    if (now - entry.fetchedAt >= EXTERNAL_OBJECT_SUMMARY_STALE_MS) {
      companyCache.entries.delete(issueId);
    }
  }
  while (companyCache.entries.size > EXTERNAL_OBJECT_SUMMARY_CACHE_MAX_ENTRIES) {
    const oldestKey = companyCache.entries.keys().next().value;
    if (oldestKey === undefined) break;
    companyCache.entries.delete(oldestKey);
  }
}

export function invalidateIssueExternalObjectSummaryCache(
  queryClient: QueryClient,
  companyId: string,
  issueIds?: readonly string[],
) {
  const companyCache = externalObjectSummaryCacheByClient.get(queryClient)?.byCompany.get(companyId);
  if (!companyCache) return;
  companyCache.generation += 1;
  if (!issueIds) {
    companyCache.entries.clear();
    companyCache.inFlight.clear();
    return;
  }
  for (const issueId of issueIds) {
    companyCache.entries.delete(issueId);
    companyCache.inFlight.delete(issueId);
  }
}

function getCompanySummaryCache(
  queryClient: QueryClient,
  companyId: string,
): CompanyExternalObjectSummaryCache {
  let clientCache = externalObjectSummaryCacheByClient.get(queryClient);
  if (!clientCache) {
    clientCache = { byCompany: new Map(), subscribed: false };
    externalObjectSummaryCacheByClient.set(queryClient, clientCache);
  }
  if (!clientCache.subscribed) {
    clientCache.subscribed = true;
    const cacheRef = clientCache;
    queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      if (key[0] !== "external-objects" || key[1] !== "issue-summaries") return;
      const targetCompanyId = key[2];
      if (typeof targetCompanyId !== "string") return;
      if (event.type === "updated" && event.action.type === "invalidate") {
        const existing = cacheRef.byCompany.get(targetCompanyId);
        if (existing) {
          existing.generation += 1;
          existing.entries.clear();
          existing.inFlight.clear();
        }
        cacheRef.byCompany.delete(targetCompanyId);
      } else if (
        event.type === "removed" &&
        queryClient.getQueryCache().findAll({
          queryKey: ["external-objects", "issue-summaries", targetCompanyId],
        }).length === 0
      ) {
        const existing = cacheRef.byCompany.get(targetCompanyId);
        if (existing) {
          existing.generation += 1;
          existing.entries.clear();
          existing.inFlight.clear();
        }
        cacheRef.byCompany.delete(targetCompanyId);
      }
    });
  }
  let companyCache = clientCache.byCompany.get(companyId);
  if (!companyCache) {
    companyCache = { entries: new Map(), inFlight: new Map(), generation: 0 };
    clientCache.byCompany.set(companyId, companyCache);
  }
  return companyCache;
}

export async function fetchIssueExternalObjectSummariesInBatches(
  companyId: string,
  issueIds: readonly string[],
) {
  const summaries: Record<string, ExternalObjectSummary> = {};
  for (let index = 0; index < issueIds.length; index += EXTERNAL_OBJECT_SUMMARY_BATCH_SIZE) {
    const batch = issueIds.slice(index, index + EXTERNAL_OBJECT_SUMMARY_BATCH_SIZE);
    const response = await externalObjectsApi.getIssueSummaries(companyId, batch);
    Object.assign(summaries, response.summaries);
  }
  return { summaries };
}

export async function fetchIssueExternalObjectSummariesWithCache(
  queryClient: QueryClient,
  companyId: string,
  issueIds: readonly string[],
) {
  const companyCache = getCompanySummaryCache(queryClient, companyId);
  const now = Date.now();
  const summaries: Record<string, ExternalObjectSummary> = {};
  const pending: Array<{ issueId: string; promise: Promise<ExternalObjectSummary | null> }> = [];
  const missingIds: string[] = [];

  for (const issueId of issueIds) {
    const cached = companyCache.entries.get(issueId);
    if (cached) {
      if (now - cached.fetchedAt < EXTERNAL_OBJECT_SUMMARY_STALE_MS) {
        if (cached.summary !== null) {
          summaries[issueId] = cached.summary;
        }
        continue;
      }
      companyCache.entries.delete(issueId);
    }
    const existingInFlight = companyCache.inFlight.get(issueId);
    if (existingInFlight) {
      pending.push({ issueId, promise: existingInFlight });
      continue;
    }
    missingIds.push(issueId);
  }

  if (missingIds.length > 0) {
    const requestGeneration = companyCache.generation;
    const batchPromise = fetchIssueExternalObjectSummariesInBatches(companyId, missingIds);
    const itemPromises = new Map<string, Promise<ExternalObjectSummary | null>>();
    for (const issueId of missingIds) {
      const itemPromise = batchPromise.then((response) => {
        const summary = response.summaries[issueId] ?? null;
        if (companyCache.generation === requestGeneration) {
          companyCache.entries.delete(issueId);
          companyCache.entries.set(issueId, { summary, fetchedAt: Date.now() });
        }
        return summary;
      });
      itemPromises.set(issueId, itemPromise);
      companyCache.inFlight.set(issueId, itemPromise);
      pending.push({ issueId, promise: itemPromise });
    }
    void batchPromise
      .then(() => {
        if (companyCache.generation === requestGeneration) {
          pruneCompanySummaryCache(companyCache, Date.now());
        }
      })
      .finally(() => {
        for (const issueId of missingIds) {
          if (companyCache.inFlight.get(issueId) === itemPromises.get(issueId)) {
            companyCache.inFlight.delete(issueId);
          }
        }
      })
      .catch(() => {});
  }

  if (pending.length > 0) {
    const resolved = await Promise.all(
      pending.map(async ({ issueId, promise }) => ({ issueId, summary: await promise })),
    );
    for (const { issueId, summary } of resolved) {
      if (summary !== null) {
        summaries[issueId] = summary;
      }
    }
  }

  return { summaries };
}

/**
 * Browser-side mention-source label. Keep in sync with the shared formatter
 * without coupling this hook to the server-only URL canonicalization helpers.
 */
function formatMentionSourceLabel(mention: ExternalObjectMention): string {
  switch (mention.sourceKind) {
    case "title":
      return "Title";
    case "description":
      return "Description";
    case "comment":
      return "Comment";
    case "document":
      return mention.documentKey ? `Document: ${mention.documentKey}` : "Document";
    case "property":
      return mention.propertyKey ? `Property: ${mention.propertyKey}` : "Property";
    case "plugin":
      return "Plugin";
    default:
      return "Source";
  }
}

export interface IssueExternalObjectGroup {
  pill: ExternalObjectPillData;
  mentionCount: number;
  sourceLabels: string[];
  group: ExternalObjectMentionGroup;
}

export interface IssueExternalObjectsResult {
  isEnabled: boolean;
  groups: IssueExternalObjectGroup[];
  /** Lookup map for `MarkdownBody`'s `externalReferences` prop. */
  markdownReferences: MarkdownExternalReferenceMap;
  isLoading: boolean;
  isError: boolean;
  refetch: () => void;
}

function useExternalObjectsFeature() {
  const query = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const view = useQueryView(query);
  return {
    isEnabled: query.data?.enableExternalObjects === true,
    isLoaded: query.data !== undefined,
    error: query.error,
    view,
  };
}

/**
 * Loads `external_objects` for an issue and produces both the per-group rows
 * (used by the property panel and related-work section) and the markdown URL
 * lookup map (used by inline decoration). Single source of truth so every
 * surface reads from the same query result.
 */
export function useIssueExternalObjects(issueId: string | null | undefined): IssueExternalObjectsResult {
  const externalObjectsFeature = useExternalObjectsFeature();
  const enabled = externalObjectsFeature.isEnabled && Boolean(issueId);
  const query = useQuery({
    queryKey: queryKeys.externalObjects.byIssue(issueId ?? "__none__"),
    queryFn: ({ signal }) => externalObjectsApi.listForIssue(issueId!, { signal }),
    enabled,
    staleTime: 60_000,
  });

  const groups = useMemo<IssueExternalObjectGroup[]>(() => {
    const data = query.data ?? [];
    return data
      .filter((entry): entry is ExternalObjectMentionGroup => Boolean(entry.object))
      .map((entry) => {
        const object = entry.object!;
        const sourceLabels = entry.sourceLabels && entry.sourceLabels.length > 0
          ? entry.sourceLabels
          : Array.from(new Set(entry.mentions.map(formatMentionSourceLabel)));
        return {
          group: entry,
          mentionCount: entry.mentionCount ?? entry.mentions.length,
          sourceLabels,
          pill: {
            providerKey: object.providerKey,
            objectType: object.objectType,
            displayKey: object.displayKey,
            iconKey: object.iconKey,
            statusCategory: object.statusCategory,
            liveness: object.liveness,
            displayTitle: object.displayTitle,
            statusLabel: object.statusLabel,
            statusIconKey: object.statusIconKey,
            url: object.sanitizedCanonicalUrl,
          },
        };
      });
  }, [query.data]);

  const markdownReferences = useMemo<MarkdownExternalReferenceMap>(() => {
    const result: MarkdownExternalReferenceMap = {};
    for (const { group } of groups) {
      const object = group.object;
      if (!object) continue;
      // Index by the object's canonical URL.
      const canonical = normalizeExternalObjectHref(object.sanitizedCanonicalUrl ?? null);
      if (canonical) {
        result[canonical] = {
          providerKey: object.providerKey,
          objectType: object.objectType,
          displayKey: object.displayKey,
          iconKey: object.iconKey,
          statusCategory: object.statusCategory,
          liveness: object.liveness,
          statusLabel: object.statusLabel,
          statusIconKey: object.statusIconKey,
          displayTitle: object.displayTitle,
        };
      }
      // Also index by every mention's sanitized display URL so user-pasted
      // hrefs that differ only in case/punctuation still resolve.
      for (const mention of group.mentions) {
        const normalizedMention = normalizeExternalObjectHref(
          mention.sanitizedDisplayUrl ?? null,
        );
        if (normalizedMention && !result[normalizedMention]) {
          result[normalizedMention] = {
            providerKey: object.providerKey,
            objectType: object.objectType,
            displayKey: object.displayKey,
            iconKey: object.iconKey,
            statusCategory: object.statusCategory,
            liveness: object.liveness,
            statusLabel: object.statusLabel,
            statusIconKey: object.statusIconKey,
            displayTitle: object.displayTitle,
          };
        }
      }
    }
    return result;
  }, [groups]);

  const view = useQueryView(query);

  // Loaded objects stay on screen through an outage; only a real failure is
  // reported as an error, and an outage before the first load counts as loading.
  const viewKind = view.kind;
  return {
    isEnabled: externalObjectsFeature.isEnabled,
    groups,
    markdownReferences,
    isLoading: enabled && (query.isLoading || viewKind === "reconnecting"),
    isError: viewKind === "error",
    refetch: view.retry,
  };
}

export function useIssueExternalObjectSummary(issueId: string | null | undefined): {
  summary: ExternalObjectSummary | null;
  isLoading: boolean;
} {
  const externalObjectsFeature = useExternalObjectsFeature();
  const enabled = externalObjectsFeature.isEnabled && Boolean(issueId);
  const query = useQuery({
    queryKey: queryKeys.externalObjects.issueSummary(issueId ?? "__none__"),
    queryFn: ({ signal }) => externalObjectsApi.getIssueSummary(issueId!, { signal }),
    enabled,
    staleTime: 60_000,
  });
  return {
    summary: query.data ?? null,
    isLoading: enabled && query.isLoading,
  };
}

export function useIssueExternalObjectSummaries(
  companyId: string | null | undefined,
  issueIds: readonly string[],
): {
  summaries: Map<string, ExternalObjectSummary>;
  isLoading: boolean;
  isReady: boolean;
  error: Error | null;
  refetch: () => void;
} {
  const queryClient = useQueryClient();
  const externalObjectsFeature = useExternalObjectsFeature();
  const normalizedIssueIds = useMemo(
    () => [...new Set(issueIds.filter((issueId) => issueId.length > 0))].sort(),
    [issueIds],
  );
  const enabled = externalObjectsFeature.isEnabled && Boolean(companyId) && normalizedIssueIds.length > 0;
  const query = useQuery({
    queryKey: queryKeys.externalObjects.issueSummaries(companyId ?? "__none__", normalizedIssueIds),
    queryFn: () => fetchIssueExternalObjectSummariesWithCache(queryClient, companyId!, normalizedIssueIds),
    enabled,
    staleTime: EXTERNAL_OBJECT_SUMMARY_STALE_MS,
    refetchOnWindowFocus: false,
  });
  const view = useQueryView(query);
  const summaries = useMemo(
    () => new Map(Object.entries(query.data?.summaries ?? {})),
    [query.data?.summaries],
  );
  const refetch = useCallback(() => {
    if (externalObjectsFeature.view.kind === "error") {
      externalObjectsFeature.view.retry();
      return;
    }
    if (companyId) {
      invalidateIssueExternalObjectSummaryCache(queryClient, companyId, normalizedIssueIds);
    }
    view.retry();
  }, [companyId, externalObjectsFeature.view, normalizedIssueIds, queryClient, view]);
  return {
    summaries,
    isLoading: (!externalObjectsFeature.isLoaded && externalObjectsFeature.view.kind !== "error")
      || (enabled && (query.isLoading || view.kind === "reconnecting")),
    isReady: externalObjectsFeature.isLoaded && (!enabled || query.data !== undefined),
    error: externalObjectsFeature.view.kind === "error" ? externalObjectsFeature.error : view.kind === "error" ? query.error : null,
    refetch,
  };
}

export function useProjectExternalObjectSummary(projectId: string | null | undefined): {
  summary: ExternalObjectSummary | null;
  isLoading: boolean;
} {
  const externalObjectsFeature = useExternalObjectsFeature();
  const enabled = externalObjectsFeature.isEnabled && Boolean(projectId);
  const query = useQuery({
    queryKey: queryKeys.externalObjects.projectSummary(projectId ?? "__none__"),
    queryFn: ({ signal }) => externalObjectsApi.getProjectSummary(projectId!, { signal }),
    enabled,
    staleTime: 60_000,
  });
  return {
    summary: query.data ?? null,
    isLoading: enabled && query.isLoading,
  };
}
