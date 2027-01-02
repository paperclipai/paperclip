import type { DocumentRevision, IssueDocument } from "@paperclipai/shared";

type DocumentRevisionState = {
  currentRevision: DocumentRevision;
  revisions: DocumentRevision[];
};

function toTimestamp(value: Date | string | null | undefined) {
  if (!value) return 0;
  const timestamp = new Date(value).getTime();
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function sortRevisionsDescending(revisions: DocumentRevision[]) {
  return [...revisions].sort((a, b) => {
    if (a.revisionNumber !== b.revisionNumber) {
      return b.revisionNumber - a.revisionNumber;
    }
    const createdAtDelta = toTimestamp(b.createdAt) - toTimestamp(a.createdAt);
    if (createdAtDelta !== 0) return createdAtDelta;
    return b.id.localeCompare(a.id);
  });
}

function createCurrentRevisionSnapshot(document: IssueDocument): DocumentRevision {
  return {
    id: document.latestRevisionId ?? `${document.id}-latest`,
    companyId: document.companyId,
    documentId: document.id,
    issueId: document.issueId,
    key: document.key,
    revisionNumber: document.latestRevisionNumber,
    title: document.title,
    format: document.format,
    body: document.body,
    changeSummary: null,
    createdByAgentId: document.updatedByAgentId ?? document.createdByAgentId,
    createdByUserId: document.updatedByUserId ?? document.createdByUserId,
    createdAt: document.updatedAt,
  };
}

export function deriveDocumentRevisionState(
  document: IssueDocument,
  revisions: DocumentRevision[],
): DocumentRevisionState {
  const sortedRevisions = sortRevisionsDescending(revisions);
  const currentSnapshot = createCurrentRevisionSnapshot(document);
  const highestFetchedRevision = sortedRevisions[0] ?? null;
  const documentAppearsStale = Boolean(
    highestFetchedRevision && highestFetchedRevision.revisionNumber > document.latestRevisionNumber,
  );

  const currentRevision = documentAppearsStale
    ? highestFetchedRevision!
    : sortedRevisions.find((revision) => revision.id === document.latestRevisionId) ?? currentSnapshot;

  const revisionsWithCurrent = sortRevisionsDescending([currentRevision, ...sortedRevisions]);
  const dedupedRevisions: DocumentRevision[] = [];
  const seenRevisionIds = new Set<string>();

  for (const revision of revisionsWithCurrent) {
    if (seenRevisionIds.has(revision.id)) continue;
    seenRevisionIds.add(revision.id);
    dedupedRevisions.push(revision);
  }

  return {
    currentRevision,
    revisions: dedupedRevisions,
  };
}

const EDITING_SESSION_GAP_MS = 10 * 60_000;

export function isSameEditingSession(earlier: Date | string, later: Date | string): boolean {
  return toTimestamp(later) - toTimestamp(earlier) <= EDITING_SESSION_GAP_MS;
}

interface RevisionAuthorship {
  createdAt: Date | string;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  changeSummary: string | null;
  contributorUserIds?: string[] | null;
}

export interface DocumentRevisionGroup<T> {
  latest: T;
  revisions: T[];
}

export function editorIdsOf(revisions: readonly RevisionAuthorship[]): string[] {
  return [...new Set([...revisions].reverse().flatMap(({ contributorUserIds, createdByUserId }) =>
    contributorUserIds?.length ? contributorUserIds : createdByUserId ?? []))];
}

export function groupDocumentRevisions<T extends RevisionAuthorship>(
  revisions: readonly T[],
  askedAt: readonly (Date | string)[] = [],
): DocumentRevisionGroup<T>[] {
  const isPlainEdit = (revision: T) => Boolean(revision.createdByUserId) && !revision.createdByAgentId && !revision.changeSummary;
  const questions = askedAt.map(toTimestamp);
  const groups: DocumentRevisionGroup<T>[] = [];
  for (const revision of revisions) {
    const group = groups.at(-1);
    const next = group?.revisions.at(-1);
    const wasAskedAbout = next !== undefined && questions.some((time) =>
      time >= toTimestamp(revision.createdAt) && time < toTimestamp(next.createdAt));
    if (group && next && isPlainEdit(next) && isPlainEdit(revision) && !wasAskedAbout && isSameEditingSession(revision.createdAt, next.createdAt)) {
      group.revisions.push(revision);
    } else {
      groups.push({ latest: revision, revisions: [revision] });
    }
  }
  return groups;
}

export function joinNames(names: readonly string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}
