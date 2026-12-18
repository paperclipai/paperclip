import type { Issue } from "@paperclipai/shared";

/** Context never promotes an unrelated or orphaned automated task to a result. */
export function includeIssueHierarchyContext(matches: Issue[], context: Issue[]): Issue[] {
  const byId = new Map([...context, ...matches].map((issue) => [issue.id, issue]));
  const result = new Map(matches.map((issue) => [issue.id, issue]));
  for (const match of matches) {
    const visited = new Set([match.id]);
    let parentId = match.parentId;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      result.set(parent.id, parent);
      parentId = parent.parentId;
    }
  }
  // Descendants are rooted at matches, not at contextual ancestors.
  const descendantIds = new Set(matches.map((issue) => issue.id));
  let changed = true;
  while (changed) {
    changed = false;
    for (const issue of context) {
      if (!descendantIds.has(issue.id) && issue.parentId && descendantIds.has(issue.parentId)) {
        descendantIds.add(issue.id);
        result.set(issue.id, issue);
        changed = true;
      }
    }
  }
  return [...result.values()];
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw new DOMException("The operation was aborted.", "AbortError");
}

const HIERARCHY_CHUNK_SIZE = 100;
const HIERARCHY_CHUNK_CONCURRENCY = 3;

/** Load ancestor chains breadth-first in bounded batches, halting immediately if aborted. */
export async function loadIssueHierarchyAncestors(
  companyId: string,
  parentIds: readonly string[],
  readAncestors: (ids: string[], options?: { signal?: AbortSignal }) => Promise<Issue[]>,
  options?: { signal?: AbortSignal },
): Promise<Issue[]> {
  const signal = options?.signal;
  throwIfAborted(signal);
  const rows: Issue[] = [];
  const visited = new Set<string>();
  let frontier = [...parentIds];
  while (frontier.length > 0) {
    throwIfAborted(signal);
    const next: string[] = [];
    for (let offset = 0; offset < frontier.length; offset += 100) {
      throwIfAborted(signal);
      const ids = frontier.slice(offset, offset + 100);
      ids.forEach((id) => visited.add(id));
      const batch = await readAncestors(ids, options);
      throwIfAborted(signal);
      for (const issue of batch) {
        if (issue.companyId !== companyId) continue;
        rows.push(issue);
        if (issue.parentId && !visited.has(issue.parentId)) next.push(issue.parentId);
      }
    }
    frontier = [...new Set(next)].filter((id) => !visited.has(id));
  }
  return rows;
}

/** Batch each breadth-first frontier; leaf-heavy lists need one read, not one per task. */
export async function loadIssueHierarchyChildren(
  companyId: string,
  matches: Issue[],
  collapsedParents: string[],
  rowBudget: number,
  readChildren: (
    parentIds: string[],
    limit: number,
    offset: number,
    oneChildPerParent?: boolean,
    options?: { signal?: AbortSignal },
  ) => Promise<Issue[]>,
  options?: { signal?: AbortSignal },
): Promise<{ issues: Issue[]; hasMore: boolean }> {
  const signal = options?.signal;
  throwIfAborted(signal);
  const context: Issue[] = [];
  const visited = new Set<string>();
  const fetched = new Set<string>();
  const collapsed = new Set(collapsedParents);
  let requests = 0;
  let loadedRows = 0;
  let probes = 0;
  let moreCollapsedMarkers = false;
  let frontier = [...new Set(matches.map((issue) => issue.id))];
  while (frontier.length > 0 && loadedRows < rowBudget) {
    throwIfAborted(signal);
    const next: string[] = [];
    const collapsedFrontier = frontier.filter((id) => collapsed.has(id) && !visited.has(id));
    const collapsedIds = collapsedFrontier.slice(0, Math.max(0, rowBudget - probes));
    moreCollapsedMarkers ||= collapsedIds.length < collapsedFrontier.length;
    collapsedFrontier.forEach((id) => visited.add(id));
    // One child is enough to keep a collapsed parent's expand affordance. These
    // markers must not spend the budget reserved for expanded, readable rows.
    const collapsedChunks: string[][] = [];
    for (let start = 0; start < collapsedIds.length; start += HIERARCHY_CHUNK_SIZE) {
      collapsedChunks.push(collapsedIds.slice(start, start + HIERARCHY_CHUNK_SIZE));
    }
    for (let waveStart = 0; waveStart < collapsedChunks.length; waveStart += HIERARCHY_CHUNK_CONCURRENCY) {
      throwIfAborted(signal);
      const wave = collapsedChunks.slice(waveStart, waveStart + HIERARCHY_CHUNK_CONCURRENCY);
      const waveMarkers = await Promise.all(
        wave.map((batch) => readChildren(batch, batch.length, 0, true, options)),
      );
      throwIfAborted(signal);
      for (let index = 0; index < wave.length; index += 1) {
        probes += wave[index]!.length;
        for (const child of waveMarkers[index]!) {
          if (child.companyId !== companyId || fetched.has(child.id)) continue;
          fetched.add(child.id);
          context.push(child);
        }
      }
    }
    const expandedChunks: string[][] = [];
    for (let start = 0; start < frontier.length; start += HIERARCHY_CHUNK_SIZE) {
      const parentIds = frontier.slice(start, start + HIERARCHY_CHUNK_SIZE).filter((id) => !visited.has(id));
      if (parentIds.length > 0) expandedChunks.push(parentIds);
    }
    let chunkIndex = 0;
    while (chunkIndex < expandedChunks.length && loadedRows < rowBudget) {
      throwIfAborted(signal);
      const remainingRequests = rowBudget - requests;
      if (remainingRequests <= 0) return { issues: context, hasMore: true };
      const waveSize = Math.min(
        HIERARCHY_CHUNK_CONCURRENCY,
        expandedChunks.length - chunkIndex,
        remainingRequests,
      );
      const wave = expandedChunks.slice(chunkIndex, chunkIndex + waveSize);
      for (const parentIds of wave) {
        parentIds.forEach((id) => visited.add(id));
      }
      const initialLimit = Math.min(HIERARCHY_CHUNK_SIZE, rowBudget - loadedRows);
      requests += wave.length;
      const waveRows = await Promise.all(
        wave.map((parentIds) => readChildren(parentIds, initialLimit, 0, undefined, options)),
      );
      throwIfAborted(signal);
      for (let index = 0; index < wave.length; index += 1) {
        const parentIds = wave[index]!;
        const rows = waveRows[index]!;
        const hasSubsequentChunks = chunkIndex + index + 1 < expandedChunks.length;
        let truncatedByBudget = false;
        for (const child of rows) {
          if (child.companyId !== companyId || fetched.has(child.id)) continue;
          if (loadedRows >= rowBudget) {
            truncatedByBudget = true;
            break;
          }
          fetched.add(child.id);
          context.push(child);
          loadedRows += 1;
          if (!visited.has(child.id)) next.push(child.id);
        }
        if (truncatedByBudget) return { issues: context, hasMore: true };
        if (loadedRows >= rowBudget) {
          if (rows.length >= initialLimit || hasSubsequentChunks || next.length > 0) {
            return { issues: context, hasMore: true };
          }
          break;
        }
        if (rows.length >= initialLimit) {
          let offset = rows.length;
          while (loadedRows < rowBudget) {
            throwIfAborted(signal);
            if (requests >= rowBudget) return { issues: context, hasMore: true };
            requests += 1;
            const limit = Math.min(HIERARCHY_CHUNK_SIZE, rowBudget - loadedRows);
            const moreRows = await readChildren(parentIds, limit, offset, undefined, options);
            throwIfAborted(signal);
            for (const child of moreRows) {
              if (child.companyId !== companyId || fetched.has(child.id)) continue;
              if (loadedRows >= rowBudget) return { issues: context, hasMore: true };
              fetched.add(child.id);
              context.push(child);
              loadedRows += 1;
              if (!visited.has(child.id)) next.push(child.id);
            }
            if (moreRows.length < limit) break;
            offset += moreRows.length;
            if (loadedRows >= rowBudget) return { issues: context, hasMore: true };
          }
          if (loadedRows >= rowBudget && (hasSubsequentChunks || next.length > 0)) {
            return { issues: context, hasMore: true };
          }
        }
      }
      chunkIndex += wave.length;
    }
    frontier = [...new Set(next)].filter((id) => !visited.has(id));
  }
  return { issues: context, hasMore: moreCollapsedMarkers || frontier.length > 0 };
}
