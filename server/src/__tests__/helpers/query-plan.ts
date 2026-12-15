import { randomUUID } from "node:crypto";
import type { createDb } from "@paperclipai/db";

export type CapturedQuery = { query: string; params: unknown[] };

export type GenericPlanNode = {
  type: string;
  index?: string;
  relation?: string;
  sortKey?: string[];
  loops?: number;
  removed: number;
};

export async function captureClientQueries<T>(
  planDb: ReturnType<typeof createDb>,
  fn: () => Promise<T>,
): Promise<{ result: T; queries: CapturedQuery[] }> {
  const queries: CapturedQuery[] = [];
  const client = planDb.$client as unknown as { unsafe: (...args: unknown[]) => unknown };
  const origUnsafe = client.unsafe.bind(client);
  client.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
    if (typeof query === "string") {
      queries.push({ query, params: Array.isArray(params) ? params : [] });
    }
    return origUnsafe(query, params, opts);
  };
  try {
    return { result: await fn(), queries };
  } finally {
    client.unsafe = origUnsafe;
  }
}

function flattenPlan(node: Record<string, unknown>, out: GenericPlanNode[] = []): GenericPlanNode[] {
  out.push({
    type: String(node["Node Type"] ?? ""),
    index: typeof node["Index Name"] === "string" ? node["Index Name"] : undefined,
    relation: typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined,
    sortKey: Array.isArray(node["Sort Key"]) ? node["Sort Key"].map(String) : undefined,
    loops: typeof node["Actual Loops"] === "number" ? node["Actual Loops"] : undefined,
    removed: Number(node["Rows Removed by Filter"] ?? 0),
  });
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) flattenPlan(child as Record<string, unknown>, out);
  }
  return out;
}

export async function explainGenericPlanTree(
  planDb: ReturnType<typeof createDb>,
  captured: CapturedQuery,
): Promise<Record<string, unknown>> {
  const stmtName = `plan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await planDb.$client.unsafe("SET plan_cache_mode = force_generic_plan");
  try {
    await planDb.$client.unsafe(`PREPARE ${stmtName} AS ${captured.query}`);
    const [meta] = await planDb.$client`
      select parameter_types::text[] as parameter_types
      from pg_prepared_statements
      where name = ${stmtName}
    `;
    const paramTypes = (meta?.parameter_types as string[] | undefined) ?? [];
    const argsSql = captured.params
      .map((val, idx) => {
        const typ = paramTypes[idx] ?? "text";
        if (val === null || val === undefined) return `NULL::${typ}`;
        if (val instanceof Date) return `'${val.toISOString()}'::${typ}`;
        if (Array.isArray(val)) {
          return `ARRAY[${val.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(",")}]::${typ}`;
        }
        return `'${String(val).replace(/'/g, "''")}'::${typ}`;
      })
      .join(", ");
    const execSql = captured.params.length > 0 ? `EXECUTE ${stmtName}(${argsSql})` : `EXECUTE ${stmtName}`;
    const [explained] = await planDb.$client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${execSql}`);
    return (explained["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
  } finally {
    await planDb.$client.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
    await planDb.$client.unsafe("RESET plan_cache_mode").catch(() => {});
  }
}

export async function explainGenericPlan(
  planDb: ReturnType<typeof createDb>,
  captured: CapturedQuery,
): Promise<GenericPlanNode[]> {
  return flattenPlan(await explainGenericPlanTree(planDb, captured));
}
