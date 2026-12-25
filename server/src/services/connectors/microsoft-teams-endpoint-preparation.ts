type MicrosoftTeamsEndpoint = { id: string; connectionId: string };

/**
 * Prepare at most two Microsoft Teams endpoints concurrently, preserving
 * candidate order and stopping before the next pair if either check fails.
 */
export async function prepareMicrosoftTeamsEndpoints<T>(
  endpoints: readonly MicrosoftTeamsEndpoint[],
  resolve: (endpoint: MicrosoftTeamsEndpoint) => Promise<T[]>,
): Promise<T[]> {
  const contributions: T[] = [];
  for (let offset = 0; offset < endpoints.length; offset += 2) {
    const results = await Promise.allSettled(
      endpoints
        .slice(offset, offset + 2)
        .map(async (endpoint) => resolve(endpoint)),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    for (const result of results) {
      if (result.status === "fulfilled") contributions.push(...result.value);
    }
  }
  return contributions;
}
