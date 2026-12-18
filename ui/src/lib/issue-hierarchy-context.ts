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

type RowConsumeStatus = "complete" | "moreInChunk" | "budgetExhausted";

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

async function mapInWaves<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += concurrency) {
    throwIfAborted(signal);
    const wave = items.slice(start, start + concurrency);
    const waveResults = await Promise.all(wave.map((item, offset) => fn(item, start + offset)));
    throwIfAborted(signal);
    results.push(...waveResults);
  }
  return results;
}

function allocateWaveLimits(remainingBudget: number, waveSize: number): number[] {
  const base = Math.floor(remainingBudget / waveSize);
  const extra = remainingBudget % waveSize;
  return Array.from({ length: waveSize }, (_, index) =>
    Math.min(HIERARCHY_CHUNK_SIZE, base + (index < extra ? 1 : 0)),
  );
}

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
    const chunks = chunkArray(frontier, HIERARCHY_CHUNK_SIZE);
    const batches = await mapInWaves(chunks, HIERARCHY_CHUNK_CONCURRENCY, signal, (ids) => {
      ids.forEach((id) => visited.add(id));
      return readAncestors(ids, options);
    });
    for (const batch of batches) {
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
    const consumeExpandedRows = (rows: Issue[], limit: number): RowConsumeStatus => {
      for (const child of rows) {
        if (child.companyId !== companyId || fetched.has(child.id)) continue;
        if (loadedRows >= rowBudget) return "budgetExhausted";
        fetched.add(child.id);
        context.push(child);
        loadedRows += 1;
        if (!visited.has(child.id)) next.push(child.id);
      }
      if (loadedRows >= rowBudget) {
        return rows.length >= limit ? "budgetExhausted" : "complete";
      }
      return rows.length >= limit ? "moreInChunk" : "complete";
    };
    const collapsedFrontier = frontier.filter((id) => collapsed.has(id) && !visited.has(id));
    const collapsedIds = collapsedFrontier.slice(0, Math.max(0, rowBudget - probes));
    moreCollapsedMarkers ||= collapsedIds.length < collapsedFrontier.length;
    collapsedFrontier.forEach((id) => visited.add(id));
    // One child is enough to keep a collapsed parent's expand affordance. These
    // markers must not spend the budget reserved for expanded, readable rows.
    const collapsedChunks = chunkArray(collapsedIds, HIERARCHY_CHUNK_SIZE);
    const collapsedBatches = await mapInWaves(
      collapsedChunks,
      HIERARCHY_CHUNK_CONCURRENCY,
      signal,
      (batch) => readChildren(batch, batch.length, 0, true, options),
    );
    for (let index = 0; index < collapsedChunks.length; index += 1) {
      probes += collapsedChunks[index]!.length;
      for (const child of collapsedBatches[index]!) {
        if (child.companyId !== companyId || fetched.has(child.id)) continue;
        fetched.add(child.id);
        context.push(child);
      }
    }
    const expandedChunks = chunkArray(frontier, HIERARCHY_CHUNK_SIZE)
      .map((chunk) => chunk.filter((id) => !visited.has(id)))
      .filter((chunk) => chunk.length > 0);
    let chunkIndex = 0;
    while (chunkIndex < expandedChunks.length && loadedRows < rowBudget) {
      throwIfAborted(signal);
      const remainingRequests = rowBudget - requests;
      if (remainingRequests <= 0) return { issues: context, hasMore: true };
      const remainingBudget = rowBudget - loadedRows;
      const waveSize = Math.min(
        HIERARCHY_CHUNK_CONCURRENCY,
        expandedChunks.length - chunkIndex,
        remainingRequests,
        remainingBudget,
      );
      const wave = expandedChunks.slice(chunkIndex, chunkIndex + waveSize);
      const waveLimits = allocateWaveLimits(remainingBudget, wave.length);
      for (const parentIds of wave) {
        parentIds.forEach((id) => visited.add(id));
      }
      requests += wave.length;
      const waveRows = await Promise.all(
        wave.map((parentIds, index) => readChildren(parentIds, waveLimits[index]!, 0, undefined, options)),
      );
      throwIfAborted(signal);
      for (let index = 0; index < wave.length; index += 1) {
        const parentIds = wave[index]!;
        const initialRows = waveRows[index]!;
        const initialLimit = waveLimits[index]!;
        const hasSubsequentChunks = chunkIndex + index + 1 < expandedChunks.length;
        let status = consumeExpandedRows(initialRows, initialLimit);
        let offset = initialRows.length;
        while (status === "moreInChunk") {
          throwIfAborted(signal);
          if (requests >= rowBudget) return { issues: context, hasMore: true };
          requests += 1;
          const limit = Math.min(HIERARCHY_CHUNK_SIZE, rowBudget - loadedRows);
          const moreRows = await readChildren(parentIds, limit, offset, undefined, options);
          throwIfAborted(signal);
          status = consumeExpandedRows(moreRows, limit);
          offset += moreRows.length;
        }
        if (status === "budgetExhausted") return { issues: context, hasMore: true };
        if (loadedRows >= rowBudget) {
          if (hasSubsequentChunks || next.length > 0) return { issues: context, hasMore: true };
          break;
        }
      }
      chunkIndex += wave.length;
    }
    frontier = [...new Set(next)].filter((id) => !visited.has(id));
  }
  return { issues: context, hasMore: moreCollapsedMarkers || frontier.length > 0 };
}
