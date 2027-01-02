export function takeCompanyWorkBatch<T extends { companyId: string }>(
  ordered: readonly T[],
  limit: number,
  afterCompany: string | null = null,
  accept?: (entry: T) => boolean,
): { entries: T[]; lastCompany: string | null } {
  const grouped = new Map<string, T[]>();
  for (const entry of ordered) {
    const group = grouped.get(entry.companyId);
    if (group) group.push(entry); else grouped.set(entry.companyId, [entry]);
  }
  const companies = [...grouped.keys()].sort();
  const next = afterCompany === null ? 0 : companies.findIndex(id => id > afterCompany);
  const start = next < 0 ? 0 : next;
  const rotation = [...companies.slice(start), ...companies.slice(0, start)].map((companyId) => ({
    companyId,
    list: grouped.get(companyId)!,
    cursor: 0,
  }));
  const entries: T[] = [];
  let lastCompany = afterCompany;
  while (entries.length < limit) {
    let added = false;
    for (const bucket of rotation) {
      while (bucket.cursor < bucket.list.length) {
        const entry = bucket.list[bucket.cursor++];
        if (accept && !accept(entry)) continue;
        entries.push(entry); lastCompany = bucket.companyId; added = true;
        break;
      }
      if (entries.length === limit) break;
    }
    if (!added) break;
  }
  return { entries, lastCompany };
}
