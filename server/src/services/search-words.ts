export const searchWords = (query: string) => query.split(/\s+/u).filter(Boolean);
