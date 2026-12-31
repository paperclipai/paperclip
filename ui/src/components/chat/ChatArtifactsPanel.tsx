import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Layers,
  Lock,
  MoreHorizontal,
  Package,
  PanelRightOpen,
  Plus,
  Trash2,
  Unlock,
} from "lucide-react";
import {
  isArtifactReviewDocumentKey,
  SYSTEM_ISSUE_DOCUMENT_KEYS,
  type CompanyArtifact,
  type CompanyArtifactGroup,
  type Issue,
  type IssueDocument,
} from "@paperclipai/shared";
import { artifactsApi, type ArtifactGroupBy, type ArtifactKindFilter } from "@/api/artifacts";
import { authApi } from "@/api/auth";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { ArtifactsListView } from "@/components/artifacts/ArtifactsListView";
import { ArtifactLayoutToggle, ArtifactsToolbar, type ArtifactsLayout } from "@/components/artifacts/ArtifactsToolbar";
import { artifactDocumentKey } from "@/components/artifacts/ArtifactPreview";
import { ArtifactEmptyGraphic } from "@/components/artifacts/v1/ArtifactEmptyGraphic";
import {
  ArtifactSingleTile,
  ArtifactStackTile,
  ArtifactTileGrid,
  ArtifactsV1Filters,
  artifactsV1View,
  displayNameOf,
  EMPTY_GRAPHIC_KIND,
  sourceLabel,
  subjectFromCompanyArtifact,
  type ArtifactsV1View,
} from "@/components/artifacts/v1";
import { EmptyState } from "@/components/EmptyState";
import { PageSkeleton } from "@/components/PageSkeleton";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import type { TaskDocumentEditorOptions } from "@/components/issue-properties/IssuePropertiesArtifactsTab";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDraftOwner } from "@/hooks/useDraftOwner";
import { useIssueDocuments } from "@/hooks/useIssueDocuments";
import { clearDraft, loadStructuredDraft, saveStructuredDraft } from "@/lib/composer-draft";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { documentDisplayTitle, isGeneralTaskDocumentKey } from "@/lib/issue-artifacts";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { ChatArtifactDetailView } from "./ChatArtifactDetailView";

const ARTIFACTS_PAGE_SIZE = 30;
const SEARCH_DEBOUNCE_MS = 250;
const LAYOUT_STORAGE_KEY = DEVICE_STORAGE_KEYS.artifactsLayout;
const LAYOUTS = new Set<ArtifactsLayout>(["grid", "compact", "list"]);
const SYSTEM_DOC_KEYS: ReadonlySet<string> = new Set(SYSTEM_ISSUE_DOCUMENT_KEYS);
const DOCUMENT_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

type StoredNewDocumentDraft = {
  isNew: true;
  key: string;
  title: string;
  body: string;
  baseRevisionId: null;
};

function newDocumentDraftStorageKey(scope: string): string {
  return `paperclip:new-document-draft:v1:${scope}`;
}

function loadStoredNewDocumentDraft(scope: string | null): StoredNewDocumentDraft | null {
  if (!scope) return null;
  const stored = loadStructuredDraft<Partial<StoredNewDocumentDraft> | null>(
    newDocumentDraftStorageKey(scope),
    null,
  );
  if (
    !stored ||
    stored.isNew !== true ||
    typeof stored.key !== "string" ||
    typeof stored.title !== "string" ||
    typeof stored.body !== "string"
  ) {
    return null;
  }
  if (!stored.key.trim() && !stored.title.trim() && !stored.body.trim()) return null;
  return { isNew: true, key: stored.key, title: stored.title, body: stored.body, baseRevisionId: null };
}

function clearStoredNewDocumentDraft(
  scope: string | null,
  expected?: { key: string; title: string; body: string },
) {
  if (!scope) return;
  if (expected) {
    const current = loadStoredNewDocumentDraft(scope);
    if (
      current &&
      (current.key !== expected.key || current.title !== expected.title || current.body !== expected.body)
    ) {
      return;
    }
  }
  clearDraft(newDocumentDraftStorageKey(scope));
}

function slugifyDocumentKey(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function validateNewDocumentKey(key: string): string | null {
  const trimmed = key.trim().toLowerCase();
  if (!trimmed) return "Enter a document key (for example: notes or spec).";
  if (!DOCUMENT_KEY_PATTERN.test(trimmed)) {
    return "Key must start with a letter or number and use only lowercase letters, numbers, hyphens, or underscores.";
  }
  if (!isGeneralTaskDocumentKey(trimmed)) {
    if (trimmed === "plan") return "Create and revise Plans in the task conversation.";
    if (isArtifactReviewDocumentKey(trimmed)) return "Review this document through its work product.";
    return "This document key is reserved for task state.";
  }
  return null;
}

function readStoredLayout(): ArtifactsLayout {
  try {
    const stored = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    return stored && LAYOUTS.has(stored as ArtifactsLayout) ? (stored as ArtifactsLayout) : "grid";
  } catch {
    return "grid";
  }
}

function artifactIdentityKey(artifact: CompanyArtifact): string {
  return `${artifact.source}:${artifact.id}`;
}

function sortByUpdatedAtDesc<T extends { updatedAt: string }>(items: readonly T[]): T[] {
  return items
    .map((item) => ({ item, ts: Date.parse(item.updatedAt) }))
    .sort((a, b) => b.ts - a.ts)
    .map((entry) => entry.item);
}

function toConversationDocumentArtifact(issue: Issue, doc: IssueDocument): CompanyArtifact {
  const issueRef = issue.identifier ?? issue.id;
  const updatedAt =
    typeof doc.updatedAt === "string"
      ? doc.updatedAt
      : new Date(doc.updatedAt).toISOString();
  return {
    id: `document:${doc.id}`,
    source: "document",
    mediaKind: "document",
    title: documentDisplayTitle(doc),
    previewText: doc.body ? doc.body.replace(/[#>*_`~\[\]()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 220) : null,
    contentType: "text/markdown",
    contentPath: null,
    openPath: null,
    downloadPath: null,
    issue: {
      id: issue.id,
      identifier: issue.identifier ?? issue.id,
      title: issue.title?.trim() || "This chat",
    },
    project: null,
    createdByAgent: null,
    updatedAt,
    href: `/issues/${encodeURIComponent(issueRef)}#document-${encodeURIComponent(doc.key)}`,
  };
}

export interface SelectedArtifactGroup {
  issueId: string;
  identifier: string;
  title: string;
}

/** Optional deterministic dataset for Storybook stories and offline tests. */
export interface ChatArtifactsPanelFixture {
  artifacts: CompanyArtifact[];
  groups?: CompanyArtifactGroup[];
  documentsByKey?: Record<string, IssueDocument>;
  textContentById?: Record<string, string>;
  initialView?: ArtifactsV1View;
  initialLayout?: ArtifactsLayout;
  initialQuery?: string;
  initialSelectedGroup?: SelectedArtifactGroup | null;
  initialSelectedArtifact?: CompanyArtifact | null;
}

export interface ChatArtifactsPanelProps {
  companyId: string;
  agentId: string;
  projectId?: string | null;
  conversationIssue?: Issue;
  documentEditor?: TaskDocumentEditorOptions;
  /** Optional escape hatch to open a document in its own dedicated right-panel tab. */
  onOpenDocumentInTab?: (doc: { issueId: string; documentKey: string; title: string }) => void;
  /** Optional fixture data for Storybook stories and deterministic tests. */
  fixture?: ChatArtifactsPanelFixture;
}

function filterFixtureArtifacts(
  artifacts: CompanyArtifact[],
  kind: ArtifactKindFilter,
  query: string,
  groupIssueId?: string,
): CompanyArtifact[] {
  const needle = query.trim().toLowerCase();
  return artifacts.filter((artifact) => {
    if (groupIssueId && artifact.issue.id !== groupIssueId) return false;
    if (kind !== "all") {
      if (kind === "upload") {
        if (artifact.source !== "attachment") return false;
      } else if (artifact.mediaKind !== kind) {
        return false;
      }
    }
    if (!needle) return true;
    return (
      artifact.title.toLowerCase().includes(needle) ||
      (artifact.previewText ?? "").toLowerCase().includes(needle) ||
      artifact.issue.identifier.toLowerCase().includes(needle) ||
      artifact.issue.title.toLowerCase().includes(needle)
    );
  });
}

function buildGroupsFromArtifacts(artifacts: CompanyArtifact[]): CompanyArtifactGroup[] {
  const byIssue = new Map<string, CompanyArtifact[]>();
  for (const artifact of artifacts) {
    const bucket = byIssue.get(artifact.issue.id) ?? [];
    bucket.push(artifact);
    byIssue.set(artifact.issue.id, bucket);
  }
  const groups = [...byIssue.entries()].map(([issueId, items]): CompanyArtifactGroup => {
    const sorted = sortByUpdatedAtDesc(items);
    const newest = sorted[0]!;
    return {
      id: `task:${issueId}`,
      groupBy: "task",
      title: newest.issue.title,
      issue: newest.issue,
      count: sorted.length,
      mediaKinds: [...new Set(sorted.map((item) => item.mediaKind))],
      updatedAt: newest.updatedAt,
      href: `/issues/${encodeURIComponent(newest.issue.identifier)}`,
      previewArtifacts: sorted.slice(0, 3),
    };
  });
  return sortByUpdatedAtDesc(groups);
}

export function ChatArtifactsPanel({
  companyId,
  agentId,
  projectId,
  conversationIssue,
  documentEditor,
  onOpenDocumentInTab,
  fixture,
}: ChatArtifactsPanelProps) {
  const queryClient = useQueryClient();
  const [view, setView] = useState<ArtifactsV1View>(fixture?.initialView ?? "tasks");
  const [layout, setLayout] = useState<ArtifactsLayout>(fixture?.initialLayout ?? readStoredLayout);
  const [draftQuery, setDraftQuery] = useState(fixture?.initialQuery ?? "");
  const [query, setQuery] = useState((fixture?.initialQuery ?? "").trim());
  const [selectedGroup, setSelectedGroup] = useState<SelectedArtifactGroup | null>(
    fixture?.initialSelectedGroup ?? null,
  );
  const [selectedArtifact, setSelectedArtifact] = useState<CompanyArtifact | null>(
    fixture?.initialSelectedArtifact ?? null,
  );
  const [creatingDoc, setCreatingDoc] = useState(false);
  const [newDocTitle, setNewDocTitle] = useState("");
  const [newDocKey, setNewDocKey] = useState("");
  const [newDocKeyEdited, setNewDocKeyEdited] = useState(false);
  const [newDocBody, setNewDocBody] = useState("");
  const [newDocError, setNewDocError] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [docActionError, setDocActionError] = useState<string | null>(null);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const createFormSessionRef = useRef(0);
  const restoredDraftScopeRef = useRef<string | null>(null);
  const draftOwner = useDraftOwner();
  const newDraftScope =
    !fixture && draftOwner !== undefined && conversationIssue?.id
      ? `${draftOwner}:${conversationIssue.id}:general`
      : null;

  const groupBy: ArtifactGroupBy = view === "tasks" ? "task" : "none";
  const kind: ArtifactKindFilter = view === "tasks" ? "all" : view;
  const viewingStackList = groupBy !== "none" && !selectedGroup;
  const viewingSelectedStack = groupBy !== "none" && Boolean(selectedGroup);
  const isFixture = Boolean(fixture);

  // Reset navigation when switching chats/projects.
  useEffect(() => {
    if (isFixture) return;
    createFormSessionRef.current += 1;
    restoredDraftScopeRef.current = null;
    setSelectedGroup(null);
    setSelectedArtifact(null);
    setCreatingDoc(false);
    setNewDocTitle("");
    setNewDocKey("");
    setNewDocKeyEdited(false);
    setNewDocBody("");
    setNewDocError(null);
    setConfirmDeleteOpen(false);
    setDocActionError(null);
  }, [agentId, projectId, conversationIssue?.id, isFixture]);

  // Restore any unfinished account-scoped new-document draft for this conversation.
  useEffect(() => {
    if (!newDraftScope || restoredDraftScopeRef.current === newDraftScope) return;
    restoredDraftScopeRef.current = newDraftScope;
    const stored = loadStoredNewDocumentDraft(newDraftScope);
    if (!stored) return;
    setNewDocTitle(stored.title);
    setNewDocKey(stored.key);
    setNewDocKeyEdited(Boolean(stored.key && stored.key !== slugifyDocumentKey(stored.title)));
    setNewDocBody(stored.body);
    setNewDocError(null);
    setCreatingDoc(true);
  }, [newDraftScope]);

  // Persist unfinished new-document draft changes to account-scoped storage.
  useEffect(() => {
    if (!newDraftScope || !creatingDoc) return;
    const hasContent = Boolean(newDocTitle.trim() || newDocKey.trim() || newDocBody.trim());
    if (hasContent) {
      saveStructuredDraft(newDocumentDraftStorageKey(newDraftScope), {
        isNew: true,
        key: newDocKey,
        title: newDocTitle,
        body: newDocBody,
        baseRevisionId: null,
      });
    } else {
      clearDraft(newDocumentDraftStorageKey(newDraftScope));
    }
  }, [creatingDoc, newDocBody, newDocKey, newDocTitle, newDraftScope]);

  useEffect(() => {
    setConfirmDeleteOpen(false);
    setDocActionError(null);
  }, [selectedArtifact]);

  useEffect(() => {
    const trimmed = draftQuery.trim();
    if (trimmed === query) return;
    const handle = window.setTimeout(() => setQuery(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [draftQuery, query]);

  const selectLayout = useCallback((next: ArtifactsLayout) => {
    setLayout(next);
    if (isFixture) return;
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, next);
    } catch {
      return;
    }
  }, [isFixture]);

  const selectView = useCallback((next: ArtifactsV1View) => {
    setView(next);
    setSelectedGroup(null);
    setSelectedArtifact(null);
    setCreatingDoc(false);
  }, []);

  const selectGroupBy = useCallback((next: ArtifactGroupBy) => {
    setSelectedGroup(null);
    setSelectedArtifact(null);
    setCreatingDoc(false);
    setView(next === "none" ? "all" : "tasks");
  }, []);

  const selectKind = useCallback((next: ArtifactKindFilter) => {
    setSelectedGroup(null);
    setSelectedArtifact(null);
    setCreatingDoc(false);
    setView(next);
  }, []);

  const scopeParams = useMemo(
    () => (projectId ? { projectId } : { agentId }),
    [agentId, projectId],
  );
  const queryScopeKey = projectId ? `project:${projectId}` : `agent:${agentId}`;

  const artifactsQuery = useInfiniteQuery({
    queryKey: [
      ...queryKeys.artifacts.list(companyId, kind, query, groupBy, selectedGroup?.issueId),
      "chat-panel",
      queryScopeKey,
    ],
    queryFn: ({ pageParam, signal }) =>
      artifactsApi.list(
        companyId,
        {
          scope: "library",
          ...scopeParams,
          kind,
          q: query || undefined,
          groupBy,
          groupIssueId: selectedGroup?.issueId,
          limit: ARTIFACTS_PAGE_SIZE,
          cursor: pageParam,
        },
        { signal },
      ),
    enabled: !isFixture && Boolean(companyId) && Boolean(projectId || agentId),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    placeholderData: (previousData, previousQuery) => {
      const prevKey = previousQuery?.queryKey;
      if (
        Array.isArray(prevKey) &&
        prevKey[0] === "artifacts" &&
        prevKey[1] === companyId &&
        prevKey[prevKey.length - 1] === queryScopeKey
      ) {
        return previousData;
      }
      return undefined;
    },
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const conversationDocsQuery = useIssueDocuments(
    !isFixture && conversationIssue?.id ? conversationIssue.id : undefined,
  );

  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: !isFixture && Boolean(conversationIssue),
  });
  const canManageConversationDocs = !isFixture && Boolean(conversationIssue) && Boolean(sessionQuery.data?.user?.id);

  const docsByIssueAndKey = useMemo(() => {
    const map = new Map<string, IssueDocument>();
    for (const doc of conversationDocsQuery.data ?? []) {
      map.set(`${doc.issueId}:${doc.key}`, doc);
    }
    if (fixture?.documentsByKey) {
      for (const [key, doc] of Object.entries(fixture.documentsByKey)) {
        map.set(`${doc.issueId}:${doc.key || key}`, doc);
      }
    }
    return map;
  }, [conversationDocsQuery.data, fixture?.documentsByKey]);

  const { isFetching, isFetchingNextPage, hasNextPage, fetchNextPage } = artifactsQuery;
  const artifactsView = useQueryView(artifactsQuery);

  // General documents on the conversation issue.
  // The server's `scope: "library"` query only includes agent-authored documents
  // matching the active scope (`projectId` or `agentId`, where agent attribution
  // is `createdByAgentId ?? updatedByAgentId`). Track documents excluded by that
  // server scope separately so Tasks view includes human-authored and
  // other-agent conversation documents without double-counting in-scope docs.
  const { conversationExtraDocs, conversationUnscopedDocs } = useMemo<{
    conversationExtraDocs: CompanyArtifact[];
    conversationUnscopedDocs: CompanyArtifact[];
  }>(() => {
    if (isFixture || !conversationIssue) {
      return { conversationExtraDocs: [], conversationUnscopedDocs: [] };
    }
    const generalDocs = (conversationDocsQuery.data ?? []).filter(
      (doc) => !isArtifactReviewDocumentKey(doc.key) && !SYSTEM_DOC_KEYS.has(doc.key),
    );
    if (generalDocs.length === 0) {
      return { conversationExtraDocs: [], conversationUnscopedDocs: [] };
    }
    const allArtifacts: CompanyArtifact[] = [];
    const unscopedArtifacts: CompanyArtifact[] = [];
    for (const doc of generalDocs) {
      const artifact = toConversationDocumentArtifact(conversationIssue, doc);
      allArtifacts.push(artifact);
      const attributedAgentId = doc.createdByAgentId ?? doc.updatedByAgentId;
      const includedInServerLibrary = Boolean(attributedAgentId) && (
        projectId
          ? conversationIssue.projectId === projectId
          : attributedAgentId === agentId
      );
      if (!includedInServerLibrary) {
        unscopedArtifacts.push(artifact);
      }
    }
    return { conversationExtraDocs: allArtifacts, conversationUnscopedDocs: unscopedArtifacts };
  }, [agentId, conversationDocsQuery.data, conversationIssue, isFixture, projectId]);

  const serverArtifacts = useMemo(
    () => artifactsQuery.data?.pages.flatMap((page) => page.artifacts) ?? [],
    [artifactsQuery.data],
  );
  const serverGroups = useMemo(
    () => artifactsQuery.data?.pages.flatMap((page) => page.groups ?? []) ?? [],
    [artifactsQuery.data],
  );

  const artifacts = useMemo(() => {
    if (fixture) {
      return filterFixtureArtifacts(fixture.artifacts, kind, query, selectedGroup?.issueId);
    }
    if (conversationExtraDocs.length === 0) return serverArtifacts;
    const eligibleDocs = filterFixtureArtifacts(conversationExtraDocs, kind, query, selectedGroup?.issueId);
    if (eligibleDocs.length === 0) return serverArtifacts;
    const seen = new Set(serverArtifacts.map(artifactIdentityKey));
    const missing = eligibleDocs.filter((doc) => !seen.has(artifactIdentityKey(doc)));
    if (missing.length === 0) return serverArtifacts;
    return sortByUpdatedAtDesc([...missing, ...serverArtifacts]);
  }, [conversationExtraDocs, fixture, kind, query, selectedGroup?.issueId, serverArtifacts]);

  const groups = useMemo(() => {
    if (fixture) {
      const matching = filterFixtureArtifacts(fixture.artifacts, "all", query);
      if (fixture.groups && !query) return fixture.groups;
      return buildGroupsFromArtifacts(matching);
    }
    if (conversationUnscopedDocs.length === 0) return serverGroups;
    const matchingUnscopedDocs = filterFixtureArtifacts(conversationUnscopedDocs, "all", query);
    if (matchingUnscopedDocs.length === 0) return serverGroups;
    const conversationId = conversationIssue?.id;
    if (!conversationId) return serverGroups;
    const existingIndex = serverGroups.findIndex((g) => g.issue.id === conversationId);
    if (existingIndex >= 0) {
      const existing = serverGroups[existingIndex]!;
      const seen = new Set(existing.previewArtifacts.map(artifactIdentityKey));
      const additions = matchingUnscopedDocs.filter((doc) => !seen.has(artifactIdentityKey(doc)));
      if (additions.length === 0) return serverGroups;
      const mergedPreview = sortByUpdatedAtDesc([...additions, ...existing.previewArtifacts]).slice(0, 3);
      const next = [...serverGroups];
      next[existingIndex] = {
        ...existing,
        count: existing.count + additions.length,
        updatedAt: mergedPreview[0]?.updatedAt ?? existing.updatedAt,
        previewArtifacts: mergedPreview,
      };
      return next;
    }
    const conversationGroups = buildGroupsFromArtifacts(matchingUnscopedDocs);
    return sortByUpdatedAtDesc([...conversationGroups, ...serverGroups]);
  }, [conversationUnscopedDocs, conversationIssue?.id, fixture, query, serverGroups]);

  const fixtureArtifactsByGroupIssueId = useMemo(() => {
    if (!fixture) return undefined;
    const map = new Map<string, CompanyArtifact[]>();
    const filtered = filterFixtureArtifacts(fixture.artifacts, kind, query);
    for (const artifact of filtered) {
      const list = map.get(artifact.issue.id) ?? [];
      list.push(artifact);
      map.set(artifact.issue.id, list);
    }
    return map;
  }, [fixture, kind, query]);

  const extraArtifactsByGroupIssueId = useMemo(() => {
    if (isFixture || !conversationIssue || conversationExtraDocs.length === 0) return undefined;
    const filtered = filterFixtureArtifacts(conversationExtraDocs, kind, query, conversationIssue.id);
    if (filtered.length === 0) return undefined;
    return new Map<string, CompanyArtifact[]>([[conversationIssue.id, filtered]]);
  }, [conversationExtraDocs, conversationIssue, isFixture, kind, query]);

  const createDocumentMutation = useMutation({
    mutationFn: async (input: {
      issueId: string;
      key: string;
      rawKey: string;
      title: string | null;
      rawTitle: string;
      body: string;
      formSession: number;
      draftScope: string | null;
    }) =>
      issuesApi.upsertDocument(input.issueId, input.key, {
        title: input.title,
        format: "markdown",
        body: input.body,
        baseRevisionId: null,
      }),
    onSuccess: async (created, input) => {
      clearStoredNewDocumentDraft(input.draftScope, {
        key: input.rawKey,
        title: input.rawTitle,
        body: input.body,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(input.issueId) }),
        queryClient.invalidateQueries({ queryKey: ["artifacts", companyId] }),
      ]);
      if (createFormSessionRef.current !== input.formSession) return;
      if (!conversationIssue || conversationIssue.id !== input.issueId) return;
      setCreatingDoc(false);
      setNewDocTitle("");
      setNewDocKey("");
      setNewDocKeyEdited(false);
      setNewDocBody("");
      setNewDocError(null);
      setSelectedArtifact(toConversationDocumentArtifact(conversationIssue, created));
    },
    onError: (err, input) => {
      if (createFormSessionRef.current !== input.formSession) return;
      setNewDocError(describeError(err, { action: "create the document" }).body);
    },
  });

  const toggleLockMutation = useMutation({
    mutationFn: async (input: { issueId: string; key: string; lock: boolean }) =>
      input.lock
        ? issuesApi.lockDocument(input.issueId, input.key)
        : issuesApi.unlockDocument(input.issueId, input.key),
    onSuccess: async (updated, input) => {
      setDocActionError(null);
      queryClient.setQueryData([...queryKeys.issues.documents(input.issueId), input.key], updated);
      await queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(input.issueId) });
    },
    onError: (err) => {
      setDocActionError(describeError(err, { action: "update the document lock" }).body);
    },
  });

  const deleteDocumentMutation = useMutation({
    mutationFn: async (input: { issueId: string; key: string }) =>
      issuesApi.deleteDocument(input.issueId, input.key),
    onSuccess: async (_res, input) => {
      setDocActionError(null);
      setConfirmDeleteOpen(false);
      setSelectedArtifact(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(input.issueId) }),
        queryClient.invalidateQueries({ queryKey: ["artifacts", companyId] }),
      ]);
    },
    onError: (err) => {
      setDocActionError(describeError(err, { action: "delete the document" }).body);
    },
  });

  const openGroup = useCallback((group: CompanyArtifactGroup) => {
    setSelectedArtifact(null);
    setCreatingDoc(false);
    setSelectedGroup({
      issueId: group.issue.id,
      identifier: group.issue.identifier,
      title: group.title,
    });
  }, []);

  const openArtifactInline = useCallback((artifact: CompanyArtifact) => {
    setCreatingDoc(false);
    setSelectedArtifact(artifact);
  }, []);

  const openTarget = useCallback(
    (artifact: CompanyArtifact): { onClick: () => void } => ({
      onClick: () => openArtifactInline(artifact),
    }),
    [openArtifactInline],
  );

  const goToRoot = useCallback(() => {
    createFormSessionRef.current += 1;
    setSelectedArtifact(null);
    setSelectedGroup(null);
    setCreatingDoc(false);
  }, []);

  const startNewDocument = useCallback(() => {
    createFormSessionRef.current += 1;
    setSelectedArtifact(null);
    const stored = loadStoredNewDocumentDraft(newDraftScope);
    if (stored) {
      setNewDocTitle(stored.title);
      setNewDocKey(stored.key);
      setNewDocKeyEdited(Boolean(stored.key && stored.key !== slugifyDocumentKey(stored.title)));
      setNewDocBody(stored.body);
    } else {
      setNewDocTitle("");
      setNewDocKey("");
      setNewDocKeyEdited(false);
      setNewDocBody("");
    }
    setNewDocError(null);
    setCreatingDoc(true);
  }, [newDraftScope]);

  const cancelNewDocument = useCallback(() => {
    createFormSessionRef.current += 1;
    clearStoredNewDocumentDraft(newDraftScope);
    setNewDocTitle("");
    setNewDocKey("");
    setNewDocKeyEdited(false);
    setNewDocBody("");
    setCreatingDoc(false);
    setNewDocError(null);
  }, [newDraftScope]);

  const handleCreateDocumentSubmit = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      if (!conversationIssue) return;
      const normalizedKey = newDocKey.trim().toLowerCase();
      const validationError = validateNewDocumentKey(normalizedKey);
      if (validationError) {
        setNewDocError(validationError);
        return;
      }
      setNewDocError(null);
      createDocumentMutation.mutate({
        issueId: conversationIssue.id,
        key: normalizedKey,
        rawKey: newDocKey,
        title: newDocTitle.trim() || null,
        rawTitle: newDocTitle,
        body: newDocBody,
        formSession: createFormSessionRef.current,
        draftScope: newDraftScope,
      });
    },
    [conversationIssue, createDocumentMutation, newDocBody, newDocKey, newDocTitle, newDraftScope],
  );

  const showBreadcrumbs = Boolean(selectedGroup || selectedArtifact || creatingDoc);
  const selectedArtifactName = selectedArtifact
    ? displayNameOf(subjectFromCompanyArtifact(selectedArtifact))
    : null;
  const selectedDocKey = selectedArtifact ? artifactDocumentKey(selectedArtifact) : null;

  const owner = projectId ? "project" : "agent";
  const placeholderHasGroupsOnly =
    artifactsQuery.isPlaceholderData && !viewingStackList && serverArtifacts.length === 0 && serverGroups.length > 0;
  const placeholderHasArtifactsOnly =
    artifactsQuery.isPlaceholderData && viewingStackList && serverGroups.length === 0 && serverArtifacts.length > 0;
  const showGroupCards = placeholderHasGroupsOnly ? true : placeholderHasArtifactsOnly ? false : viewingStackList;
  const items = showGroupCards ? groups : artifacts;
  const hasItems = items.length > 0;
  const pageCount = artifactsQuery.data?.pages.length ?? 0;
  const searching = query.length > 0;

  useEffect(() => {
    if (isFixture || selectedArtifact || creatingDoc || !hasItems) return;
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetching || isFetchingNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          void fetchNextPage();
        }
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [creatingDoc, fetchNextPage, hasItems, hasNextPage, isFetching, isFetchingNextPage, isFixture, pageCount, selectedArtifact]);

  const emptyMessage = showGroupCards
    ? searching
      ? "No tasks match this search."
      : projectId
        ? "This project doesn't have any artifacts yet."
        : "This agent hasn't produced any artifacts yet."
    : searching
      ? "Nothing matches this search."
      : viewingSelectedStack
        ? "Nothing in this task matches the current filters."
        : kind === "all"
          ? projectId
            ? "This project doesn't have any artifacts yet."
            : "This agent hasn't produced any artifacts yet."
          : "Nothing of this type yet.";

  const activeInitialDoc = useMemo(() => {
    if (!selectedArtifact || !selectedDocKey) return undefined;
    const candidate = docsByIssueAndKey.get(`${selectedArtifact.issue.id}:${selectedDocKey}`);
    if (!candidate || candidate.issueId !== selectedArtifact.issue.id) return undefined;
    return candidate;
  }, [docsByIssueAndKey, selectedArtifact, selectedDocKey]);

  const canManageSelectedDoc = Boolean(
    canManageConversationDocs &&
      conversationIssue &&
      selectedArtifact &&
      selectedDocKey &&
      selectedArtifact.issue.id === conversationIssue.id &&
      isGeneralTaskDocumentKey(selectedDocKey),
  );
  const selectedDocLocked = Boolean(activeInitialDoc?.lockedAt);

  return (
    <div
      data-testid="chat-artifacts-panel"
      className="@container flex h-full min-h-0 flex-col overflow-hidden"
    >
      {showBreadcrumbs ? (
        <header
          data-testid="chat-artifacts-breadcrumb-bar"
          className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3"
        >
          <nav
            aria-label="Artifacts breadcrumb"
            data-testid="chat-artifacts-breadcrumb"
            className="-mx-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="chat-artifacts-crumb-root"
              aria-label="Back to Artifacts"
              title="Back to Artifacts"
              onClick={goToRoot}
              className="h-7 shrink-0 gap-1.5 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
              <span>Artifacts</span>
            </Button>

            {creatingDoc ? (
              <>
                <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                <span
                  aria-current="page"
                  data-testid="chat-artifacts-crumb-current"
                  className="min-w-0 truncate px-1 font-medium text-foreground"
                >
                  New document
                </span>
              </>
            ) : null}

            {!creatingDoc && selectedGroup ? (
              <>
                <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                {selectedArtifact ? (
                  <button
                    type="button"
                    data-testid="chat-artifacts-crumb-group"
                    onClick={() => setSelectedArtifact(null)}
                    title={`${sourceLabel(selectedGroup.identifier)} · ${selectedGroup.title}`}
                    className="max-w-36 shrink-0 truncate rounded px-1 py-0.5 font-mono text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {sourceLabel(selectedGroup.identifier)}
                  </button>
                ) : (
                  <span
                    aria-current="page"
                    data-testid="chat-artifacts-crumb-current"
                    title={`${sourceLabel(selectedGroup.identifier)} · ${selectedGroup.title}`}
                    className="flex min-w-0 items-center gap-1.5 truncate px-1 font-medium text-foreground"
                  >
                    <span className="shrink-0 font-mono">{sourceLabel(selectedGroup.identifier)}</span>
                    <span className="truncate font-normal text-muted-foreground">{selectedGroup.title}</span>
                  </span>
                )}
              </>
            ) : null}

            {!creatingDoc && selectedArtifact && selectedArtifactName ? (
              <>
                <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                <span
                  aria-current="page"
                  data-testid="chat-artifacts-crumb-current"
                  title={selectedArtifactName}
                  className="min-w-0 truncate px-1 font-medium text-foreground"
                >
                  {selectedArtifactName}
                </span>
              </>
            ) : null}
          </nav>

          {!creatingDoc && selectedArtifact ? (
            <div className="flex shrink-0 items-center gap-1">
              {selectedDocKey && onOpenDocumentInTab ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="size-7 text-muted-foreground hover:text-foreground"
                      aria-label="Open document in own tab"
                      onClick={() =>
                        onOpenDocumentInTab({
                          issueId: selectedArtifact.issue.id,
                          documentKey: selectedDocKey,
                          title: selectedArtifactName ?? selectedArtifact.title,
                        })
                      }
                    >
                      <PanelRightOpen className="size-3.5" aria-hidden />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={4}>
                    Open in own tab
                  </TooltipContent>
                </Tooltip>
              ) : null}
              {canManageSelectedDoc && conversationIssue && selectedDocKey ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-testid="chat-artifact-doc-actions"
                      aria-label="Document actions"
                      className="size-7 text-muted-foreground hover:text-foreground"
                    >
                      <MoreHorizontal className="size-3.5" aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      data-testid="chat-artifact-doc-toggle-lock"
                      disabled={toggleLockMutation.isPending}
                      onSelect={() =>
                        toggleLockMutation.mutate({
                          issueId: conversationIssue.id,
                          key: selectedDocKey,
                          lock: !selectedDocLocked,
                        })
                      }
                    >
                      {selectedDocLocked ? (
                        <>
                          <Unlock className="size-3.5" aria-hidden />
                          Unlock document
                        </>
                      ) : (
                        <>
                          <Lock className="size-3.5" aria-hidden />
                          Lock document
                        </>
                      )}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      data-testid="chat-artifact-doc-delete"
                      variant="destructive"
                      disabled={deleteDocumentMutation.isPending}
                      onSelect={() => setConfirmDeleteOpen(true)}
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                      Delete document
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              {selectedArtifact.issue.identifier && selectedArtifact.issue.id !== conversationIssue?.id ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      asChild
                      variant="ghost"
                      size="icon-xs"
                      className="size-7 text-muted-foreground hover:text-foreground"
                    >
                      <Link
                        to={createIssueDetailPath(encodeURIComponent(selectedArtifact.issue.identifier))}
                        disableIssueQuicklook
                        aria-label={`Open ${sourceLabel(selectedArtifact.issue.identifier)}`}
                      >
                        <ArrowUpRight className="size-3.5" aria-hidden />
                      </Link>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={4}>
                    Open {sourceLabel(selectedArtifact.issue.identifier)}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          ) : null}
        </header>
      ) : null}

      {creatingDoc && conversationIssue ? (
        <div
          data-testid="chat-artifacts-new-doc-form"
          className="min-h-0 flex-1 overflow-auto scrollbar-while-scrolling px-5 py-4"
        >
          <form onSubmit={handleCreateDocumentSubmit} className="mx-auto flex w-full max-w-2xl flex-col gap-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">New document</h2>
              <p className="text-xs text-muted-foreground">
                Save a versioned Markdown document directly in this chat&apos;s artifacts.
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-xs font-medium text-foreground">
                <span>Title</span>
                <Input
                  value={newDocTitle}
                  onChange={(event) => {
                    const nextTitle = event.target.value;
                    setNewDocTitle(nextTitle);
                    if (!newDocKeyEdited) {
                      setNewDocKey(slugifyDocumentKey(nextTitle));
                    }
                  }}
                  placeholder="Meeting notes"
                  data-testid="chat-artifacts-new-doc-title"
                />
              </label>
              <label className="space-y-1.5 text-xs font-medium text-foreground">
                <span>Key</span>
                <Input
                  value={newDocKey}
                  onChange={(event) => {
                    setNewDocKeyEdited(true);
                    setNewDocKey(event.target.value);
                  }}
                  placeholder="meeting-notes"
                  className="font-mono"
                  data-testid="chat-artifacts-new-doc-key"
                />
              </label>
            </div>
            <label className="space-y-1.5 text-xs font-medium text-foreground">
              <span>Content (Markdown)</span>
              <Textarea
                value={newDocBody}
                onChange={(event) => setNewDocBody(event.target.value)}
                placeholder="Write document markdown…"
                rows={10}
                data-testid="chat-artifacts-new-doc-body"
              />
            </label>
            {newDocError ? (
              <p role="alert" className="text-xs text-destructive">
                {newDocError}
              </p>
            ) : null}
            <div className="flex w-full items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={cancelNewDocument}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                data-testid="chat-artifacts-new-doc-submit"
                disabled={createDocumentMutation.isPending}
              >
                {createDocumentMutation.isPending ? "Creating…" : "Create document"}
              </Button>
            </div>
          </form>
        </div>
      ) : selectedArtifact ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {docActionError ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 border-b border-destructive/30 bg-danger-surface px-4 py-2 text-xs text-destructive"
            >
              <span>{docActionError}</span>
              <Button type="button" variant="ghost" size="xs" onClick={() => setDocActionError(null)}>
                Dismiss
              </Button>
            </div>
          ) : null}
          {confirmDeleteOpen && conversationIssue && selectedDocKey ? (
            <div
              data-testid="chat-artifact-delete-confirm"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-danger-surface px-4 py-2.5 text-xs"
            >
              <span className="font-medium text-destructive">
                Delete &ldquo;{selectedArtifactName ?? selectedArtifact.title}&rdquo;? This cannot be undone.
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => setConfirmDeleteOpen(false)}
                  disabled={deleteDocumentMutation.isPending}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="xs"
                  data-testid="chat-artifact-delete-confirm-button"
                  disabled={deleteDocumentMutation.isPending}
                  onClick={() =>
                    deleteDocumentMutation.mutate({
                      issueId: conversationIssue.id,
                      key: selectedDocKey,
                    })
                  }
                >
                  {deleteDocumentMutation.isPending ? "Deleting…" : "Delete"}
                </Button>
              </div>
            </div>
          ) : null}
          <ChatArtifactDetailView
            companyId={companyId}
            artifact={selectedArtifact}
            conversationIssueId={conversationIssue?.id}
            agentMap={documentEditor?.agentMap}
            userProfileMap={documentEditor?.userProfileMap}
            initialDocument={activeInitialDoc}
            preloadedText={fixture?.textContentById?.[selectedArtifact.id]}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto scrollbar-while-scrolling px-4 py-3">
          <div className="space-y-4">
            <ArtifactsToolbar
              compact
              query={draftQuery}
              onQueryChange={setDraftQuery}
              groupBy={groupBy}
              onGroupByChange={selectGroupBy}
              kind={kind}
              onKindChange={selectKind}
              searchLabel="Search artifacts"
              searchPlaceholder="Search artifacts…"
              filters={
                selectedGroup ? (
                  <></>
                ) : (
                  <ArtifactsV1Filters
                    view={artifactsV1View(groupBy, kind)}
                    onViewChange={selectView}
                    size="compact"
                  />
                )
              }
              viewControls={
                <div className="flex items-center gap-1.5">
                  {!isFixture && conversationIssue ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="chat-artifacts-new-doc"
                      onClick={startNewDocument}
                      className="h-7 gap-1 px-2 text-xs"
                    >
                      <Plus className="size-3.5" aria-hidden />
                      <span>New doc</span>
                    </Button>
                  ) : null}
                  <ArtifactLayoutToggle layout={layout} onLayoutChange={selectLayout} />
                </div>
              }
            />

            {!isFixture && (artifactsView.kind === "loading" || artifactsView.kind === "reconnecting") ? (
              <PageSkeleton variant="list" />
            ) : !isFixture && artifactsView.kind === "error" ? (
              <QueryErrorState
                error={artifactsView.error}
                action={`load this ${owner}'s artifacts`}
                onRetry={artifactsView.retry}
                retrying={artifactsView.isFetching}
              />
            ) : items.length === 0 ? (
              <EmptyState
                icon={showGroupCards ? Layers : Package}
                message={emptyMessage}
                graphic={<ArtifactEmptyGraphic stack={showGroupCards} kind={EMPTY_GRAPHIC_KIND[kind]} />}
              />
            ) : layout === "list" ? (
              <ArtifactsListView
                companyId={companyId}
                groups={showGroupCards ? groups : null}
                artifacts={artifacts}
                kind={kind}
                query={query}
                openTarget={openTarget}
                agentId={projectId ? undefined : agentId}
                projectId={projectId ?? undefined}
                artifactsByGroupIssueId={fixtureArtifactsByGroupIssueId}
                extraArtifactsByGroupIssueId={extraArtifactsByGroupIssueId}
              />
            ) : (
              <ArtifactTileGrid layout={layout} surface="panel">
                {showGroupCards
                  ? groups.map((group) => {
                      const first = group.previewArtifacts[0];
                      if (group.count > 1 || !first) {
                        return (
                          <ArtifactStackTile
                            key={group.id}
                            identifier={group.issue.identifier}
                            title={group.title}
                            count={group.count}
                            updatedAt={group.updatedAt}
                            front={
                              first
                                ? subjectFromCompanyArtifact(first)
                                : {
                                    kind: "file",
                                    title: group.title,
                                    updatedAt: group.updatedAt,
                                    taskIdentifier: group.issue.identifier,
                                  }
                            }
                            onClick={() => openGroup(group)}
                          />
                        );
                      }
                      return (
                        <ArtifactSingleTile
                          key={group.id}
                          subject={subjectFromCompanyArtifact(first)}
                          onClick={() => openArtifactInline(first)}
                        />
                      );
                    })
                  : artifacts.map((artifact) => (
                      <ArtifactSingleTile
                        key={artifactIdentityKey(artifact)}
                        subject={subjectFromCompanyArtifact(artifact)}
                        onClick={() => openArtifactInline(artifact)}
                      />
                    ))}
              </ArtifactTileGrid>
            )}

            {!isFixture && items.length > 0 ? (
              <div
                ref={loadMoreRef}
                className="flex min-h-8 items-center justify-center pb-2 text-xs text-muted-foreground"
              >
                {isFetchingNextPage ? "Loading more…" : hasNextPage ? null : isFetching ? "Updating…" : null}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
