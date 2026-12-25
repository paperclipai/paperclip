import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns, issues } from "@paperclipai/db";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { getSecretProvider } from "../secrets/provider-registry.js";
import type { StoredSecretVersionMaterial } from "../secrets/types.js";
import { credentialAccessConnectionNameSql } from "./credential-access-visibility.js";
import { readRunFailureCause, withoutSqlStatementText } from "@paperclipai/shared";

/**
 * A run row's `error` without SQL statement text. Rows saved before run errors
 * were cleaned at settlement can still carry a Drizzle `Failed query:` statement
 * and its parameters; every run read that passes through here drops them.
 */
function withoutSqlRunError<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (typeof record.error !== "string") return value;
  const error = withoutSqlStatementText(record.error, readRunFailureCause(record.resultJson));
  return error === record.error ? value : { ...record, error } as T;
}

const REGISTRY_KEY = "paperclipSecretRedactions";
const OUTPUT_SECRET_KEY = "paperclipOutputSecretRedactions";
// Project only the registry: run contexts can contain megabytes of prompt data.
const registrySnapshot = sql`jsonb_build_object('paperclipSecretRedactions', ${heartbeatRuns.contextSnapshot} -> 'paperclipSecretRedactions')`;
const hasRegisteredSecretRedactions = sql<boolean>`case
  when jsonb_typeof(${heartbeatRuns.contextSnapshot} -> 'paperclipSecretRedactions') = 'array'
  then jsonb_array_length(${heartbeatRuns.contextSnapshot} -> 'paperclipSecretRedactions') > 0
  else false
end`;

export function runSecretRedactionVersionSql() {
  return sql<string>`md5(coalesce((${heartbeatRuns.contextSnapshot}->${REGISTRY_KEY})::text, ''))`;
}

type RegistryEntry = {
  fingerprintSha256: string;
  material: StoredSecretVersionMaterial;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function registryEntries(contextSnapshot: unknown, key = REGISTRY_KEY): RegistryEntry[] {
  const context = asRecord(contextSnapshot);
  const raw = context?.[key];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value) => {
    const entry = asRecord(value);
    const material = asRecord(entry?.material);
    return typeof entry?.fingerprintSha256 === "string" && material
      ? [{ fingerprintSha256: entry.fingerprintSha256, material }]
      : [];
  });
}

const STRIPPED_INTERNAL_RUN_KEYS = new Set<string>([
  REGISTRY_KEY,
  OUTPUT_SECRET_KEY,
  "nativeControllerRecovery",
  "nativeTaskSessionPublication",
  "legacyProcessSettlement",
]);

function redactText(input: string, values: readonly string[]) {
  let result = input;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (value.length > 0 && result.includes(value)) {
      result = result.split(value).join(REDACTED_EVENT_VALUE);
    }
  }
  return result;
}

function setOwnDataProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
) {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function copyPrefixBeforeKey(
  record: Record<string, unknown>,
  stopKey: string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const existingKey in record) {
    if (!Object.prototype.hasOwnProperty.call(record, existingKey)) continue;
    if (existingKey === stopKey) break;
    setOwnDataProperty(copy, existingKey, record[existingKey]);
  }
  return copy;
}

function redactRegisteredSecretValuesInternal<T>(
  input: T,
  activeValues: readonly string[],
  credentialConnectionName: string | null,
): T {
  if (typeof input === "string") {
    return (activeValues.length === 0 ? input : redactText(input, activeValues)) as T;
  }
  if (input === null || typeof input !== "object" || input instanceof Date) {
    return input;
  }
  if (Array.isArray(input)) {
    let copy: unknown[] | null = null;
    for (let index = 0; index < input.length; index += 1) {
      const current = input[index];
      const next = redactRegisteredSecretValuesInternal(
        current,
        activeValues,
        credentialConnectionName,
      );
      if (copy) {
        copy.push(next);
      } else if (next !== current) {
        copy = input.slice(0, index);
        copy.push(next);
      }
    }
    return (copy ?? input) as T;
  }
  const record = asRecord(input);
  if (!record) return input;

  let mutated: Record<string, unknown> | null = null;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    if (STRIPPED_INTERNAL_RUN_KEYS.has(key)) {
      if (!mutated) {
        mutated = copyPrefixBeforeKey(record, key);
      }
      continue;
    }
    const currentValue = record[key];
    const nextValue = key === "credentialAccess"
      ? (credentialConnectionName
          ? { connectionName: redactText(credentialConnectionName, activeValues) }
          : {})
      : redactRegisteredSecretValuesInternal(
          currentValue,
          activeValues,
          credentialConnectionName,
        );
    if (mutated) {
      setOwnDataProperty(mutated, key, nextValue);
    } else if (nextValue !== currentValue) {
      mutated = copyPrefixBeforeKey(record, key);
      setOwnDataProperty(mutated, key, nextValue);
    }
  }
  return (mutated ?? input) as T;
}

export function redactRegisteredSecretValues<T>(
  input: T,
  values: string[],
  credentialConnectionName: string | null = null,
): T {
  const activeValues = values.some((value) => value.length === 0)
    ? values.filter((value) => value.length > 0)
    : values;
  return redactRegisteredSecretValuesInternal(input, activeValues, credentialConnectionName);
}

/**
 * Task titles never hold registered secrets. Titles are checked when written
 * (see task-title-secrets.ts); a secret registered later is removed here from
 * the titles of the tasks this run works on, so readers such as live alerts can
 * show stored titles without re-reading run history.
 */
async function scrubRunTaskTitles(
  db: Db,
  companyId: string,
  run: { contextSnapshot: unknown; issueId: string | null },
  values: string[],
) {
  const context = asRecord(run.contextSnapshot);
  const paperclipIssue = asRecord(context?.paperclipIssue);
  const issueIds = [...new Set([run.issueId, context?.issueId, paperclipIssue?.id]
    .filter((id): id is string => typeof id === "string" && UUID_RE.test(id)))];
  if (issueIds.length === 0) return;
  // Longest first, so a value containing another is replaced whole. Each
  // update is atomic on the row and takes no run lock, so it cannot deadlock
  // with title writers that lock the task before its run.
  for (const value of [...values].filter(Boolean).sort((left, right) => right.length - left.length)) {
    await db.update(issues)
      .set({ title: sql`replace(${issues.title}, ${value}, ${REDACTED_EVENT_VALUE})`, updatedAt: new Date() })
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds), sql`strpos(${issues.title}, ${value}) > 0`));
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function registerEncryptedValues(db: Db, key: string, companyId: string, runId: string, values: readonly string[]) {
  const provider = getSecretProvider("local_encrypted");
  const fingerprints = new Map(values.filter(Boolean).map((value) =>
    [createHash("sha256").update(value).digest("hex"), value] as const));
  if (fingerprints.size === 0) return;
  let scrubTarget: { contextSnapshot: unknown; issueId: string | null } | null = null;
  await db.transaction(async (tx) => {
    const row = await tx.select({ contextSnapshot: heartbeatRuns.contextSnapshot, issueId: heartbeatRuns.issueId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!row) throw new Error("Heartbeat run redaction registration failed");
    scrubTarget = row;
    const registered = new Set(registryEntries(row.contextSnapshot, key).map((entry) => entry.fingerprintSha256));
    const added: RegistryEntry[] = [];
    for (const [fingerprintSha256, value] of fingerprints) {
      if (registered.has(fingerprintSha256)) continue;
      const prepared = await provider.createSecret({ value });
      added.push({ fingerprintSha256, material: prepared.material });
    }
    if (added.length === 0) return;
    const contextSnapshot = asRecord(row.contextSnapshot) ?? {};
    const currentEntries = Array.isArray(contextSnapshot[key])
      ? contextSnapshot[key]
      : [];
    await tx.update(heartbeatRuns)
      .set({
        contextSnapshot: { ...contextSnapshot, [key]: [...currentEntries, ...added] },
        updatedAt: new Date(),
      })
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
  });
  // Also on a repeat registration, so a retry after a failed scrub still cleans.
  const target = scrubTarget as { contextSnapshot: unknown; issueId: string | null } | null;
  if (key === REGISTRY_KEY && target) await scrubRunTaskTitles(db, companyId, target, [...fingerprints.values()]);
}

export function withRunRedactionHistory<T extends Record<string, unknown>>(next: T, current: unknown): T {
  const locked = asRecord(current) ?? {};
  const preserved = [REGISTRY_KEY, OUTPUT_SECRET_KEY].filter((key) => Array.isArray(locked[key]));
  return preserved.length === 0 ? next : { ...next, ...Object.fromEntries(preserved.map((key) => [key, locked[key]])) };
}

export function createRunOutputSecretStore(db: Db) {
  const provider = getSecretProvider("local_encrypted");
  const snapshot = sql`jsonb_build_object('paperclipOutputSecretRedactions', ${heartbeatRuns.contextSnapshot} -> 'paperclipOutputSecretRedactions')`;
  const valuesForRun = async (companyId: string, runId: string) => {
    const rows = await db.select({ contextSnapshot: snapshot }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
    return Promise.all(rows.flatMap((row) => registryEntries(row.contextSnapshot, OUTPUT_SECRET_KEY))
      .map((entry) => provider.resolveVersion({ material: entry.material, externalRef: null })));
  };
  return {
    registerAll: (companyId: string, runId: string, values: readonly string[]) =>
      registerEncryptedValues(db, OUTPUT_SECRET_KEY, companyId, runId, values),
    valuesForRun,
    registerAndResolveAll: async (companyId: string, runId: string, values: readonly string[]) => {
      const fingerprints = new Map(values.filter(Boolean).map((value) =>
        [createHash("sha256").update(value).digest("hex"), value] as const));
      if (fingerprints.size === 0) return valuesForRun(companyId, runId);
      let priorEntries: RegistryEntry[] = [];
      await db.transaction(async (tx) => {
        const row = await tx.select({ contextSnapshot: heartbeatRuns.contextSnapshot })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!row) throw new Error("Heartbeat run redaction registration failed");
        const existingEntries = registryEntries(row.contextSnapshot, OUTPUT_SECRET_KEY);
        const registered = new Set(existingEntries.map((entry) => entry.fingerprintSha256));
        priorEntries = existingEntries.filter((entry) => !fingerprints.has(entry.fingerprintSha256));
        const added: RegistryEntry[] = [];
        for (const [fingerprintSha256, value] of fingerprints) {
          if (registered.has(fingerprintSha256)) continue;
          const prepared = await provider.createSecret({ value });
          added.push({ fingerprintSha256, material: prepared.material });
        }
        if (added.length === 0) return;
        const contextSnapshot = asRecord(row.contextSnapshot) ?? {};
        const currentEntries = Array.isArray(contextSnapshot[OUTPUT_SECRET_KEY])
          ? contextSnapshot[OUTPUT_SECRET_KEY]
          : [];
        await tx.update(heartbeatRuns)
          .set({
            contextSnapshot: { ...contextSnapshot, [OUTPUT_SECRET_KEY]: [...currentEntries, ...added] },
            updatedAt: new Date(),
          })
          .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
      });
      const priorValues = await Promise.all(
        priorEntries.map((entry) => provider.resolveVersion({ material: entry.material, externalRef: null })),
      );
      return [...priorValues, ...fingerprints.values()];
    },
  };
}

export type PreloadedRunRedactionRow = {
  contextSnapshot: unknown;
  credentialConnectionName?: string | null;
};

export function createRunSecretRedactionRegistry(db: Db) {
  const provider = getSecretProvider("local_encrypted");

  async function valuesForRuns(rows: Array<{ contextSnapshot: unknown }>) {
    const entries = rows.flatMap((row) => registryEntries(row.contextSnapshot));
    const unique = new Map(entries.map((entry) => [entry.fingerprintSha256, entry]));
    const values = await Promise.all(
      [...unique.values()].map((entry) => provider.resolveVersion({
        material: entry.material,
        externalRef: null,
      })),
    );
    return values.sort((left, right) => right.length - left.length);
  }

  async function valuesForRun(companyId: string, runId: string, viewerUserId: string | null) {
    const rows = await db.select({ contextSnapshot: registrySnapshot, credentialConnectionName: credentialAccessConnectionNameSql(viewerUserId) })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
    return { values: await valuesForRuns(rows), credentialConnectionName: rows[0]?.credentialConnectionName ?? null };
  }

  const hasRegisteredSecretRedactionsFor = (alias: string) => {
    const col = sql.raw(`${alias}.context_snapshot`);
    return sql`case
      when jsonb_typeof(${col} -> 'paperclipSecretRedactions') = 'array'
      then jsonb_array_length(${col} -> 'paperclipSecretRedactions') > 0
      else false
    end`;
  };

  async function valuesForIssue(companyId: string, issueId: string) {
    const rows = await db
      .select({ contextSnapshot: sql<unknown>`matched.context_snapshot` })
      .from(
        sql`(
          select jsonb_build_object('paperclipSecretRedactions', hr_ctx.context_snapshot -> 'paperclipSecretRedactions') as context_snapshot
          from ${heartbeatRuns} hr_ctx
          where hr_ctx.company_id = ${companyId}::uuid
            and (hr_ctx.context_snapshot ->> 'issueId') = ${issueId}
            and ${hasRegisteredSecretRedactionsFor("hr_ctx")}
          union all
          select jsonb_build_object('paperclipSecretRedactions', hr_legacy.context_snapshot -> 'paperclipSecretRedactions') as context_snapshot
          from ${heartbeatRuns} hr_legacy
          where hr_legacy.company_id = ${companyId}::uuid
            and (hr_legacy.context_snapshot -> 'paperclipIssue' ->> 'id') = ${issueId}
            and (hr_legacy.context_snapshot ->> 'issueId') is distinct from ${issueId}
            and ${hasRegisteredSecretRedactionsFor("hr_legacy")}
        ) as matched`,
      )
      .where(sql`true`);
    return valuesForRuns(rows);
  }

  async function prepareRedactorForIssues(companyId: string, issueIds: readonly string[]) {
    const uniqueIds = [...new Set(issueIds.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return <T>(_issueId: string, value: T): T => redactRegisteredSecretValues(value, []);
    }
    const requestedSet = new Set(uniqueIds);
    const rows = await db
      .select({
        contextIssueId: sql<string | null>`matched.context_issue_id`,
        paperclipIssueId: sql<string | null>`matched.paperclip_issue_id`,
        contextSnapshot: sql<unknown>`matched.context_snapshot`,
      })
      .from(
        sql`(
          select
            hr_ctx.context_snapshot ->> 'issueId' as context_issue_id,
            hr_ctx.context_snapshot -> 'paperclipIssue' ->> 'id' as paperclip_issue_id,
            jsonb_build_object('paperclipSecretRedactions', hr_ctx.context_snapshot -> 'paperclipSecretRedactions') as context_snapshot
          from ${heartbeatRuns} hr_ctx
          where hr_ctx.company_id = ${companyId}::uuid
            and (hr_ctx.context_snapshot ->> 'issueId') = any(${sql.param(uniqueIds)}::text[])
            and ${hasRegisteredSecretRedactionsFor("hr_ctx")}
          union all
          select
            hr_legacy.context_snapshot ->> 'issueId' as context_issue_id,
            hr_legacy.context_snapshot -> 'paperclipIssue' ->> 'id' as paperclip_issue_id,
            jsonb_build_object('paperclipSecretRedactions', hr_legacy.context_snapshot -> 'paperclipSecretRedactions') as context_snapshot
          from ${heartbeatRuns} hr_legacy
          where hr_legacy.company_id = ${companyId}::uuid
            and (hr_legacy.context_snapshot -> 'paperclipIssue' ->> 'id') = any(${sql.param(uniqueIds)}::text[])
            and (hr_legacy.context_snapshot ->> 'issueId') is distinct from (hr_legacy.context_snapshot -> 'paperclipIssue' ->> 'id')
            and ${hasRegisteredSecretRedactionsFor("hr_legacy")}
        ) as matched`,
      )
      .where(sql`true`);
    const entriesByIssue = new Map<string, Map<string, RegistryEntry>>();
    const addEntries = (issueId: string | null | undefined, entries: RegistryEntry[]) => {
      if (!issueId || !requestedSet.has(issueId) || entries.length === 0) return;
      let map = entriesByIssue.get(issueId);
      if (!map) {
        map = new Map();
        entriesByIssue.set(issueId, map);
      }
      for (const entry of entries) {
        if (!map.has(entry.fingerprintSha256)) {
          map.set(entry.fingerprintSha256, entry);
        }
      }
    };
    for (const row of rows) {
      const entries = registryEntries(row.contextSnapshot);
      if (entries.length === 0) continue;
      addEntries(row.contextIssueId, entries);
      addEntries(row.paperclipIssueId, entries);
    }
    const resolved = new Map<string, Promise<string>>();
    const valuesByIssue = new Map(
      await Promise.all(
        [...entriesByIssue.entries()].map(async ([issueId, entryMap]) => {
          const values = await Promise.all(
            [...entryMap.values()].map((entry) => {
              let pending = resolved.get(entry.fingerprintSha256);
              if (!pending) {
                pending = provider.resolveVersion({ material: entry.material, externalRef: null });
                resolved.set(entry.fingerprintSha256, pending);
              }
              return pending;
            }),
          );
          return [issueId, values.sort((left, right) => right.length - left.length)] as const;
        }),
      ),
    );
    return <T>(issueId: string, value: T): T =>
      redactRegisteredSecretValues(value, valuesByIssue.get(issueId) ?? []);
  }

  async function notificationValuesForIssue(companyId: string, issueId: string) {
    const maxRuns = 128;
    const maxValues = 64;
    const maxMaterialBytes = 64 * 1024;
    const boundedSnapshot = sql`case when octet_length(coalesce((${heartbeatRuns.contextSnapshot}->'paperclipSecretRedactions')::text, '')) <= 16384
      then ${registrySnapshot} else null end`;
    const rowsById = new Map<string, { contextSnapshot: unknown }>();
    for (const [binding, order] of [
      [sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`, desc(heartbeatRuns.createdAt)],
      [sql`${heartbeatRuns.contextSnapshot}->'paperclipIssue'->>'id' = ${issueId}`, sql`${heartbeatRuns.createdAt} desc nulls last`],
    ]) {
      const rows = await db.select({ id: heartbeatRuns.id, contextSnapshot: boundedSnapshot }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), binding))
        .orderBy(order).limit(maxRuns + 1);
      if (rows.length > maxRuns || rows.some(row => row.contextSnapshot === null)) throw new Error("Task notification redaction budget exceeded");
      for (const row of rows) rowsById.set(row.id, row);
      if (rowsById.size > maxRuns) throw new Error("Task notification redaction budget exceeded");
    }
    const rows = [...rowsById.values()];
    const entries = new Map(rows.flatMap(row => registryEntries(row.contextSnapshot)).map(entry => [entry.fingerprintSha256, entry]));
    if (entries.size > maxValues || [...entries.values()].reduce((bytes, entry) => bytes + Buffer.byteLength(JSON.stringify(entry.material)), 0) > maxMaterialBytes) {
      throw new Error("Task notification redaction budget exceeded");
    }
    return valuesForRuns(rows);
  }

  async function prepareRedactorForRuns(
    companyId: string,
    runIds: readonly string[],
    viewerUserId: string | null = null,
    options?: {
      preloadedRegistries?: ReadonlyMap<string, PreloadedRunRedactionRow>;
    },
  ) {
    const uniqueIds = [...new Set(runIds)];
    if (uniqueIds.length === 0) {
      return <T extends { id: string }>(runs: T[]): T[] => runs.map((run) => withoutSqlRunError(run));
    }
    const preloaded = options?.preloadedRegistries;
    const usePreloaded = Boolean(preloaded && uniqueIds.every((id) => preloaded.has(id)));
    const rows = usePreloaded
      ? uniqueIds.map((id) => {
          const entry = preloaded!.get(id)!;
          return {
            id,
            contextSnapshot: entry.contextSnapshot,
            credentialConnectionName: entry.credentialConnectionName ?? null,
          };
        })
      : await db.select({ id: heartbeatRuns.id, contextSnapshot: registrySnapshot, credentialConnectionName: credentialAccessConnectionNameSql(viewerUserId) })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, uniqueIds)));
    // Resolve each encrypted value once per request, but apply only each run's
    // own registry. Do not retain plaintext secrets across requests.
    const resolved = new Map<string, Promise<string>>();
    const valuesByRun = new Map(await Promise.all(rows.map(async (row) => {
      const values = await Promise.all(registryEntries(row.contextSnapshot).map((entry) => {
        let value = resolved.get(entry.fingerprintSha256);
        if (!value) {
          value = provider.resolveVersion({ material: entry.material, externalRef: null });
          resolved.set(entry.fingerprintSha256, value);
        }
        return value;
      }));
      return [row.id, { values: values.sort((a, b) => b.length - a.length), credentialConnectionName: row.credentialConnectionName ?? null }] as const;
    })));
    return <T extends { id: string }>(runs: T[]): T[] => runs.map((run) => {
      const disclosure = valuesByRun.get(run.id);
      return redactRegisteredSecretValues(withoutSqlRunError(run), disclosure?.values ?? [], disclosure?.credentialConnectionName ?? null);
    });
  }

  return {
    redactionValuesForRun: async (companyId: string, runId: string) => valuesForRuns(await db
      .select({ contextSnapshot: registrySnapshot }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)))),
    redactionValuesForIssue: (companyId: string, issueId: string) => valuesForIssue(companyId, issueId),
    register: (companyId: string, runId: string, value: string) =>
      registerEncryptedValues(db, REGISTRY_KEY, companyId, runId, [value]),
    prepareRedactorForRuns,
    prepareRedactorForIssues,
    redactForRuns: async <T extends { id: string }>(
      companyId: string,
      runs: T[],
      viewerUserId: string | null = null,
      options?: {
        preloadedRegistries?: ReadonlyMap<string, PreloadedRunRedactionRow>;
      },
    ): Promise<T[]> => {
      if (runs.length === 0) return [];
      const redact = await prepareRedactorForRuns(companyId, runs.map((run) => run.id), viewerUserId, options);
      return redact(runs);
    },
    redactorForRun: async (companyId: string, runId: string, viewerUserId: string | null = null) => {
      const disclosure = await valuesForRun(companyId, runId, viewerUserId);
      return <T>(value: T): T => redactRegisteredSecretValues(withoutSqlRunError(value), disclosure.values, disclosure.credentialConnectionName);
    },
    redactForRun: async <T>(companyId: string, runId: string, value: T, viewerUserId: string | null = null): Promise<T> => {
      const disclosure = await valuesForRun(companyId, runId, viewerUserId);
      return redactRegisteredSecretValues(withoutSqlRunError(value), disclosure.values, disclosure.credentialConnectionName);
    },
    redactForIssueNotification: async <T>(companyId: string, issueId: string, value: T): Promise<T> =>
      redactRegisteredSecretValues(value, await notificationValuesForIssue(companyId, issueId)),
    redactForIssue: async <T>(companyId: string, issueId: string, value: T): Promise<T> =>
      redactRegisteredSecretValues(value, await valuesForIssue(companyId, issueId)),
  };
}
