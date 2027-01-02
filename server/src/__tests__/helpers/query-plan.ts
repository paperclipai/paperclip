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

export type ExplainGenericPlanOptions = {
  disableSeqScan?: boolean;
};

export function isPlanInspectionUtilityQuery(query: string): boolean {
  return /^\s*(?:prepare\s+plan_[0-9a-f]+\s+as\b|execute\s+plan_[0-9a-f]+\b|deallocate\s+plan_[0-9a-f]+\b|explain\s*\(|set\s+(?:local\s+)?(?:plan_cache_mode|enable_seqscan)\b|reset\s+(?:plan_cache_mode|enable_seqscan)\b)/i.test(query);
}

function captureUnsafeQueries(
  client: { unsafe: (...args: unknown[]) => unknown } | undefined,
  queries: CapturedQuery[],
): () => void {
  if (!client || typeof client.unsafe !== "function") return () => {};
  const rawUnsafe = client.unsafe;
  const origUnsafe = rawUnsafe.bind(client);
  client.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
    if (typeof query === "string" && !isPlanInspectionUtilityQuery(query)) {
      queries.push({ query, params: Array.isArray(params) ? params : [] });
    }
    return origUnsafe(query, params, opts);
  };
  return () => {
    client.unsafe = rawUnsafe;
  };
}

export async function captureClientQueries<T>(
  planDb: ReturnType<typeof createDb>,
  fn: () => Promise<T>,
): Promise<{ result: T; queries: CapturedQuery[] }> {
  const queries: CapturedQuery[] = [];
  const client = planDb.$client as unknown as { unsafe: (...args: unknown[]) => unknown };
  const restore = captureUnsafeQueries(client, queries);
  try {
    return { result: await fn(), queries };
  } finally {
    restore();
  }
}

export async function captureTransactionQueries<T>(
  baseDb: ReturnType<typeof createDb>,
  fn: (wrappedDb: ReturnType<typeof createDb>) => Promise<T>,
): Promise<{ result: T; queries: CapturedQuery[] }> {
  const queries: CapturedQuery[] = [];
  const wrappedDb = new Proxy(baseDb, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return (cb: (tx: unknown) => Promise<unknown>, config?: unknown) =>
          target.transaction(async (rawTx) => {
            const txClient = (rawTx as unknown as { session?: { client?: { unsafe: (...args: unknown[]) => unknown } } }).session?.client;
            const restore = captureUnsafeQueries(txClient, queries);
            try {
              return await cb(rawTx);
            } finally {
              restore();
            }
          }, config as never);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { result: await fn(wrappedDb), queries };
}

export function flattenRawPlan(
  node: Record<string, unknown>,
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  out.push(node);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) flattenRawPlan(child as Record<string, unknown>, out);
  }
  return out;
}

export function flattenPlan(node: Record<string, unknown>, out: GenericPlanNode[] = []): GenericPlanNode[] {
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
  options?: ExplainGenericPlanOptions,
): Promise<Record<string, unknown>> {
  if (isPlanInspectionUtilityQuery(captured.query)) {
    throw new Error(`Refusing to prepare plan-inspection utility statement: ${captured.query.slice(0, 80)}`);
  }
  const stmtName = `plan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const client = planDb.$client as typeof planDb.$client & {
    reserve?: () => Promise<typeof planDb.$client & { release: () => void }>;
  };
  const reserved = typeof client.reserve === "function" ? await client.reserve() : null;
  const conn = reserved ?? client;
  try {
    if (options?.disableSeqScan) {
      await conn.unsafe("SET enable_seqscan = off");
    }
    await conn.unsafe("SET plan_cache_mode = force_generic_plan");
    try {
      await conn.unsafe(`PREPARE ${stmtName} AS ${captured.query}`);
      const [meta] = await conn`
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
      const [explained] = await conn.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${execSql}`);
      return (explained["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
    } finally {
      await conn.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
      await conn.unsafe("RESET plan_cache_mode").catch(() => {});
      if (options?.disableSeqScan) {
        await conn.unsafe("RESET enable_seqscan").catch(() => {});
      }
    }
  } finally {
    reserved?.release();
  }
}

export async function explainGenericPlan(
  planDb: ReturnType<typeof createDb>,
  captured: CapturedQuery,
  options?: ExplainGenericPlanOptions,
): Promise<GenericPlanNode[]> {
  return flattenPlan(await explainGenericPlanTree(planDb, captured, options));
}
