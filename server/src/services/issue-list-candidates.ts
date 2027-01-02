import type { SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  selectAgentParticipationCandidates,
} from "./issue-agent-participation-candidates.js";
import { selectCreatedFromIssueCandidates } from "./issue-creation-origin.js";
import {
  selectParticipationCandidates,
  type ParticipationCandidateArchiveRow,
} from "./issue-participation-candidates.js";
import { selectSearchCandidatePage } from "./issue-search-candidates.js";
import {
  selectPriorityCandidatePage,
  selectUpdatedCandidatePage,
  type IssueUpdatedCandidate,
} from "./issue-updated-candidates.js";
import type { TaskSearch } from "./task-search.js";

export type IssueListCandidateLastActivity = {
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type IssueListCandidateSelection = {
  ids: string[];
  parentIdByIssueId?: Map<string, string | null>;
  lastActivityByIssueId: Map<string, IssueListCandidateLastActivity> | null;
  archivedIssueIds?: string[] | null;
  archiveRowsByIssueId?: Map<string, ParticipationCandidateArchiveRow> | null;
};

const MAX_TWO_PHASE_WINDOW = 5000;

export type IssueListCandidateNarrowFilters = {
  status?: string | readonly string[];
  projectId?: string;
  parentId?: string;
  parentIds?: string[];
  workspaceId?: string;
  executionWorkspaceId?: string;
  assigneeAgentId?: string | null;
  assigneeUserId?: string;
  labelId?: string;
  originKind?: string;
  originId?: string;
  channelIds?: string[];
  createdFromIssueId?: string;
  descendantOf?: string;
  touchedByUserId?: string;
  unreadForUserId?: string;
  participantAgentId?: string;
  oneChildPerParent?: boolean;
  issueIds?: string[];
  sortField?: "id" | "created" | "updated";
  sortDir?: "asc" | "desc";
};

function hasSelectiveStatusFilter(status?: string | readonly string[]): boolean {
  if (!status) return false;
  const rawParts = typeof status === "string" ? status.split(",") : status.flatMap((entry) => entry.split(","));
  const parts = rawParts
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return parts.length > 0 && !parts.includes("done");
}

function hasNarrowUpdatedFilter(filters?: IssueListCandidateNarrowFilters): boolean {
  return Boolean(
    hasSelectiveStatusFilter(filters?.status) ||
    filters?.projectId ||
    filters?.parentId ||
    filters?.parentIds?.length ||
    filters?.workspaceId ||
    filters?.executionWorkspaceId ||
    filters?.assigneeAgentId ||
    filters?.assigneeUserId ||
    filters?.labelId ||
    filters?.originKind ||
    filters?.originId ||
    filters?.channelIds?.length ||
    filters?.createdFromIssueId ||
    filters?.descendantOf ||
    filters?.touchedByUserId ||
    filters?.unreadForUserId ||
    filters?.participantAgentId,
  );
}

function toCandidateSelection(rows: IssueUpdatedCandidate[]): IssueListCandidateSelection {
  return {
    ids: rows.map((row) => row.id),
    lastActivityByIssueId: new Map(
      rows.map((row) => [
        row.id,
        { latestCommentAt: row.latestCommentAt, latestLogAt: row.latestLogAt },
      ]),
    ),
  };
}

/**
 * Dispatches Phase 1 two-phase candidate ranking for `issueService.list`.
 * Returns `null` when the query shape should use the single-phase list query.
 */
export async function selectIssueListCandidatePage(
  db: Db,
  params: {
    companyId: string;
    filters?: IssueListCandidateNarrowFilters;
    participationCandidates: boolean;
    agentParticipationCandidates?: boolean;
    createdFromCandidates?: boolean;
    participantAgentId?: string;
    createdFromIssueId?: string;
    touchedByUserId?: string;
    unreadOnly?: boolean;
    inboxArchivedByUserId?: string;
    hasSearch: boolean;
    taskSearch: TaskSearch;
    baseConditions: SQL[];
    priorityOrder: SQL;
    limit?: number;
    offset: number;
    measure?: <T>(fn: () => Promise<T>) => Promise<T>;
  },
): Promise<IssueListCandidateSelection | null> {
  const {
    companyId,
    filters,
    participationCandidates,
    agentParticipationCandidates = false,
    createdFromCandidates = false,
    participantAgentId,
    createdFromIssueId,
    touchedByUserId,
    unreadOnly = false,
    inboxArchivedByUserId,
    hasSearch,
    taskSearch,
    baseConditions,
    priorityOrder,
    limit,
    offset,
    measure = (fn) => fn(),
  } = params;

  if (participationCandidates && touchedByUserId !== undefined) {
    return measure(() => selectParticipationCandidates(db, {
      companyId,
      touchedByUserId,
      unreadOnly,
      inboxArchivedByUserId,
      baseConditions,
      priorityOrder,
      sortField: filters?.sortField,
      sortDir: filters?.sortDir,
      limit,
      offset,
    }));
  }

  if (agentParticipationCandidates && participantAgentId !== undefined) {
    return measure(() => selectAgentParticipationCandidates(db, {
      companyId,
      participantAgentId,
      baseConditions,
      priorityOrder,
      sortField: filters?.sortField,
      sortDir: filters?.sortDir,
      limit,
      offset,
    }));
  }

  if (createdFromCandidates && createdFromIssueId !== undefined) {
    return measure(() => selectCreatedFromIssueCandidates(db, {
      companyId,
      sourceIssueId: createdFromIssueId,
      baseConditions,
      priorityOrder,
      sortField: filters?.sortField,
      sortDir: filters?.sortDir,
      limit,
      offset,
    }));
  }

  if (
    limit === undefined ||
    offset + limit > MAX_TWO_PHASE_WINDOW ||
    filters?.oneChildPerParent
  ) {
    return null;
  }

  if (hasSearch) {
    return measure(() => selectSearchCandidatePage(db, {
      companyId,
      taskSearch,
      baseConditions,
      priorityOrder,
      sortField: filters?.sortField,
      sortDir: filters?.sortDir,
      limit,
      offset,
    }));
  }

  if (filters?.issueIds) {
    return null;
  }

  const narrow = hasNarrowUpdatedFilter(filters);
  if (filters?.sortField === "updated" && filters?.sortDir !== "asc") {
    return toCandidateSelection(
      await measure(() => selectUpdatedCandidatePage(db, {
        companyId,
        baseConditions,
        limit,
        offset,
        hasNarrowFilter: narrow,
      })),
    );
  }

  if (filters?.sortField === undefined) {
    return toCandidateSelection(
      await measure(() => selectPriorityCandidatePage(db, {
        companyId,
        baseConditions,
        limit,
        offset,
      })),
    );
  }

  return null;
}
