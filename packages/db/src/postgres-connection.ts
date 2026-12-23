import postgres from "postgres";
import { resolveProcessDatabasePoolMax } from "./pool-budget.js";

export function connectPostgres(connectionString: string, options: Record<string, unknown> = {}) {
  const resolvedOptions =
    options.max === undefined
      ? (() => {
          const max = resolveProcessDatabasePoolMax(process.env);
          return max !== undefined ? { ...options, max } : options;
        })()
      : options;
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return postgres(connectionString, resolvedOptions);
  }
  const host = url.searchParams.get("host");
  if (!host) return postgres(connectionString, resolvedOptions);
  url.searchParams.delete("host");
  return postgres(url.toString(), { host, ...resolvedOptions });
}
