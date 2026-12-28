import { beforeEach, describe, expect, it, vi } from "vitest";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import type { Db } from "@paperclipai/db";
import { PgDialect } from "drizzle-orm/pg-core";
import { createRunOutputSecretStore, createRunSecretRedactionRegistry, redactRegisteredSecretValues } from "../services/run-secret-redaction.js";

const secret = "q2a-exact-secret-value";

describe("registered run secret redaction", () => {
  it("omits host-only legacy settlement receipts from full and nested run responses", () => {
    const proof = { schema: "paperclip.legacy-process-settlement.v1", processPid: 42 };
    expect(redactRegisteredSecretValues({ id: "run", legacyProcessSettlement: proof,
      nested: [{ legacyProcessSettlement: proof, status: "failed" }] }, [])).toEqual({ id: "run", nested: [{ status: "failed" }] });
  });
  it("strips private credential fields and denies names unless the caller supplies an authorized projection", () => {
    const input = { resultJson: { configurationIncomplete: {
      credentialAccess: { connectionName: "private name", grantId: "private grant", secret: "private value" },
    } } };
    expect(redactRegisteredSecretValues(input, []).resultJson.configurationIncomplete.credentialAccess).toEqual({});
    expect(redactRegisteredSecretValues(input, [], "Visible name").resultJson.configurationIncomplete.credentialAccess).toEqual({ connectionName: "Visible name" });
    expect(redactRegisteredSecretValues(input, ["Visible name"], "Visible name").resultJson.configurationIncomplete.credentialAccess).toEqual({ connectionName: REDACTED_EVENT_VALUE });
  });
  it("redacts exact values across comment and heartbeat/wake projections", () => {
    const result = redactRegisteredSecretValues({
      comment: { body: `agent pasted ${secret} in a comment` },
      heartbeatContext: {
        issue: { description: `do not expose ${secret}` },
        wakeComment: { body: secret },
      },
      wakePayload: {
        comments: [{ body: `prefix-${secret}-suffix` }],
        continuationSummary: { body: secret },
      },
    }, [secret]);

    expect(result).toEqual({
      comment: { body: `agent pasted ${REDACTED_EVENT_VALUE} in a comment` },
      heartbeatContext: {
        issue: { description: `do not expose ${REDACTED_EVENT_VALUE}` },
        wakeComment: { body: REDACTED_EVENT_VALUE },
      },
      wakePayload: {
        comments: [{ body: `prefix-${REDACTED_EVENT_VALUE}-suffix` }],
        continuationSummary: { body: REDACTED_EVENT_VALUE },
      },
    });
  });

  it("redacts run detail, event, and transcript fields and strips registry material", () => {
    const result = redactRegisteredSecretValues({
      contextSnapshot: {
        issueId: "issue-1",
        paperclipSecretRedactions: [{ material: { ciphertext: "encrypted" } }],
      },
      stdoutExcerpt: `stdout ${secret}`,
      events: [{ message: secret, payload: { output: secret } }],
      log: { content: `tool returned ${secret}` },
    }, [secret]);

    expect(result).toEqual({
      contextSnapshot: { issueId: "issue-1" },
      stdoutExcerpt: `stdout ${REDACTED_EVENT_VALUE}`,
      events: [{ message: REDACTED_EVENT_VALUE, payload: { output: REDACTED_EVENT_VALUE } }],
      log: { content: `tool returned ${REDACTED_EVENT_VALUE}` },
    });
  });

  it("replaces longer registered values before overlapping shorter values", () => {
    expect(redactRegisteredSecretValues("token-extended token", ["token-extended", "token"]))
      .toBe(`${REDACTED_EVENT_VALUE} ${REDACTED_EVENT_VALUE}`);
  });

  it("preserves Date instances instead of collapsing them to empty objects (PAP-16607)", () => {
    const createdAt = new Date("2026-08-06T12:00:00.000Z");
    const result = redactRegisteredSecretValues({
      comment: { body: `agent pasted ${secret}`, createdAt, updatedAt: createdAt },
      nested: [{ finishedAt: createdAt }],
    }, [secret]);

    expect(result.comment.createdAt).toBeInstanceOf(Date);
    expect(result.comment.createdAt.toISOString()).toBe("2026-08-06T12:00:00.000Z");
    expect(result.comment.updatedAt).toBeInstanceOf(Date);
    expect(result.nested[0]?.finishedAt).toBeInstanceOf(Date);
    expect(result.comment.body).toBe(`agent pasted ${REDACTED_EVENT_VALUE}`);
  });

  it("preserves Date instances when no secret values are registered", () => {
    const createdAt = new Date("2026-08-06T12:00:00.000Z");
    const result = redactRegisteredSecretValues({ createdAt }, []);
    expect(result.createdAt).toBeInstanceOf(Date);
    expect(result.createdAt.toISOString()).toBe("2026-08-06T12:00:00.000Z");
  });

  it("returns clean objects and arrays by reference without cloning when no secret values apply", () => {
    const cleanChild = { summary: "ok", tags: ["alpha", "beta"] };
    const cleanRun = {
      id: "run-clean",
      status: "succeeded",
      createdAt: new Date("2026-08-06T12:00:00.000Z"),
      usageJson: { inputTokens: 120, outputTokens: 45 },
      contextSnapshot: { issueId: "issue-1", wakeReason: "issue_assigned" },
      resultJson: cleanChild,
    };

    expect(redactRegisteredSecretValues(cleanRun, [])).toBe(cleanRun);
    expect(redactRegisteredSecretValues(cleanRun, [""], "Unused Connection")).toBe(cleanRun);

    const dirtyInput = {
      cleanChild,
      nested: [
        cleanChild,
        {
          keep: "yes",
          paperclipSecretRedactions: [{ fingerprintSha256: "fp" }],
          paperclipOutputSecretRedactions: [{ fingerprintSha256: "out-fp" }],
          nativeControllerRecovery: { token: "internal" },
          nativeTaskSessionPublication: { token: "internal" },
          legacyProcessSettlement: { pid: 99 },
          credentialAccess: { connectionName: "hidden", secret: "raw" },
        },
      ],
    };
    const snapshotBefore = structuredClone({
      nestedSecondKeys: Object.keys(dirtyInput.nested[1]!).sort(),
    });
    const sanitized = redactRegisteredSecretValues(dirtyInput, [], "Authorized Connection");
    expect(sanitized).not.toBe(dirtyInput);
    expect(sanitized.cleanChild).toBe(cleanChild);
    expect(sanitized.nested[0]).toBe(cleanChild);
    expect(sanitized.nested[1]).toEqual({
      keep: "yes",
      credentialAccess: { connectionName: "Authorized Connection" },
    });
    expect(Object.keys(dirtyInput.nested[1]!).sort()).toEqual(snapshotBefore.nestedSecondKeys);
  });

  it("preserves an own __proto__ JSON key without mutating the prototype when copying", () => {
    const parsedWithSecret = JSON.parse(
      `{"before":"ok","__proto__":{"nested":"${secret}"},"legacyProcessSettlement":{"pid":7},"after":"${secret}"}`,
    ) as Record<string, unknown>;
    const redacted = redactRegisteredSecretValues(parsedWithSecret, [secret]);
    expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(redacted, "__proto__")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(redacted, "legacyProcessSettlement")).toBe(false);
    expect(redacted["__proto__"]).toEqual({ nested: REDACTED_EVENT_VALUE });
    expect(redacted.before).toBe("ok");
    expect(redacted.after).toBe(REDACTED_EVENT_VALUE);

    const protoAfterPrefix = JSON.parse(
      `{"legacyProcessSettlement":{"pid":7},"__proto__":{"safe":1}}`,
    ) as Record<string, unknown>;
    const strippedOnly = redactRegisteredSecretValues(protoAfterPrefix, []);
    expect(Object.getPrototypeOf(strippedOnly)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(strippedOnly, "__proto__")).toBe(true);
    expect(strippedOnly["__proto__"]).toEqual({ safe: 1 });
  });
});

const { resolveVersion, createSecret } = vi.hoisted(() => ({
  resolveVersion: vi.fn(async ({ material }) => material.value as string),
  createSecret: vi.fn(async ({ value }: { value: string }) => ({ material: { value } })),
}));
vi.mock("../secrets/provider-registry.js", () => ({ getSecretProvider: () => ({ resolveVersion, createSecret }) }));

describe("batched run secret redaction", () => {
  beforeEach(() => { resolveVersion.mockClear(); });

  function fixture(rows: unknown[]) {
    const where = vi.fn(async (_predicate: import("drizzle-orm").SQL | undefined) => rows);
    const from = vi.fn((_source: unknown) => ({ where }));
    const select = vi.fn((_columns: { contextSnapshot: import("drizzle-orm").SQL }) => ({ from }));
    return { registry: createRunSecretRedactionRegistry({ select } as unknown as Db), select, from, where };
  }

  it("reads only registry JSON once for 200 runs and resolves shared secrets once", async () => {
    const contextSnapshot = { paperclipSecretRedactions: [{ fingerprintSha256: "shared", material: { value: secret } }] };
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `run-${i}`, contextSnapshot }));
    const { registry, select, where } = fixture(rows);
    const result = await registry.redactForRuns("company-1", rows.map(row => ({ ...row, stdoutExcerpt: secret })));
    expect(select).toHaveBeenCalledTimes(1);
    expect(resolveVersion).toHaveBeenCalledTimes(1);
    expect(result.every(run => run.stdoutExcerpt === REDACTED_EVENT_VALUE)).toBe(true);
    expect(result[0].contextSnapshot).toEqual({});
    const dialect = new PgDialect();
    const predicate = dialect.sqlToQuery(where.mock.calls[0][0]!);
    expect(predicate.params).toContain("company-1");
    expect(predicate.sql).toContain('"company_id"');
    expect(dialect.sqlToQuery(select.mock.calls[0][0].contextSnapshot).sql).toContain("-> 'paperclipSecretRedactions'");
  });

  it("keeps each run's registry separate and observes new registrations on the next request", async () => {
    const rows = [{ id: "a", contextSnapshot: { paperclipSecretRedactions: [{ fingerprintSha256: "one", material: { value: secret } }] } }];
    const { registry } = fixture(rows);
    expect(await registry.redactForRuns("company", [{ id: "a", text: secret }, { id: "b", text: secret }]))
      .toEqual([{ id: "a", text: REDACTED_EVENT_VALUE }, { id: "b", text: secret }]);
    rows[0].contextSnapshot.paperclipSecretRedactions.push({ fingerprintSha256: "two", material: { value: "new-secret" } });
    expect(await registry.redactForRuns("company", [{ id: "a", text: "new-secret" }]))
      .toEqual([{ id: "a", text: REDACTED_EVENT_VALUE }]);
  });

  it("does not query for an empty list and fails closed on decryption failure", async () => {
    const { registry, select } = fixture([{ id: "a", contextSnapshot: { paperclipSecretRedactions: [{ fingerprintSha256: "one", material: {} }] } }]);
    expect(await registry.redactForRuns("company", [])).toEqual([]);
    expect(select).not.toHaveBeenCalled();
    resolveVersion.mockRejectedValueOnce(new Error("unavailable"));
    await expect(registry.redactForRuns("company", [{ id: "a", text: secret }])).rejects.toThrow("unavailable");
  });

  it("uses preloaded registries without querying DB when all run IDs are covered, and falls back fail-closed if any run ID is missing", async () => {
    const entry = { fingerprintSha256: "preloaded-one", material: { value: secret } };
    const { registry, select } = fixture([
      { id: "a", contextSnapshot: { paperclipSecretRedactions: [entry] } },
      { id: "b", contextSnapshot: { paperclipSecretRedactions: [{ fingerprintSha256: "db-two", material: { value: "db-only-secret" } }] } },
    ]);
    const preloaded = new Map([
      ["a", { contextSnapshot: { paperclipSecretRedactions: [entry] }, credentialConnectionName: null }],
    ]);

    const skipped = await registry.redactForRuns("company", [{ id: "a", text: `leak ${secret}` }], null, { preloadedRegistries: preloaded });
    expect(select).not.toHaveBeenCalled();
    expect(resolveVersion).toHaveBeenCalledTimes(1);
    expect(skipped).toEqual([{ id: "a", text: `leak ${REDACTED_EVENT_VALUE}` }]);

    const fallback = await registry.redactForRuns(
      "company",
      [{ id: "a", text: secret }, { id: "b", text: "db-only-secret" }],
      null,
      { preloadedRegistries: preloaded },
    );
    expect(select).toHaveBeenCalledTimes(1);
    expect(fallback).toEqual([{ id: "a", text: REDACTED_EVENT_VALUE }, { id: "b", text: REDACTED_EVENT_VALUE }]);
  });

  it("batches issue secret redactions in one non-empty-registry SQL query and isolates secrets per issue", async () => {
    const sharedEntry = { fingerprintSha256: "shared-fp", material: { value: secret } };
    const onlyBEntry = { fingerprintSha256: "only-b-fp", material: { value: "only-b-secret" } };
    const dualBoundEntry = { fingerprintSha256: "dual-fp", material: { value: "dual-bound-secret" } };
    const { registry, select, from } = fixture([
      { contextIssueId: "issue-a", paperclipIssueId: null, contextSnapshot: { paperclipSecretRedactions: [sharedEntry] } },
      { contextIssueId: null, paperclipIssueId: "issue-b", contextSnapshot: { paperclipSecretRedactions: [sharedEntry, onlyBEntry] } },
      { contextIssueId: "issue-a", paperclipIssueId: "issue-c", contextSnapshot: { paperclipSecretRedactions: [dualBoundEntry] } },
    ]);

    const emptyRedactor = await registry.prepareRedactorForIssues("company-1", []);
    expect(select).not.toHaveBeenCalled();
    expect(emptyRedactor("issue-a", { body: secret, paperclipSecretRedactions: ["strip-me"] })).toEqual({ body: secret });

    const redact = await registry.prepareRedactorForIssues("company-1", ["issue-a", "issue-b", "issue-c", "issue-a"]);
    expect(select).toHaveBeenCalledTimes(1);
    expect(resolveVersion).toHaveBeenCalledTimes(3);

    const dialect = new PgDialect();
    const sourceSql = dialect.sqlToQuery(from.mock.calls[0]![0] as import("drizzle-orm").SQL);
    expect(sourceSql.sql).toContain("jsonb_typeof");
    expect(sourceSql.sql).toContain("jsonb_array_length");
    expect(sourceSql.sql.toLowerCase()).toContain("union all");

    expect(redact("issue-a", { body: `${secret} and only-b-secret and dual-bound-secret` })).toEqual({
      body: `${REDACTED_EVENT_VALUE} and only-b-secret and ${REDACTED_EVENT_VALUE}`,
    });
    expect(redact("issue-b", { body: `${secret} and only-b-secret and dual-bound-secret` })).toEqual({
      body: `${REDACTED_EVENT_VALUE} and ${REDACTED_EVENT_VALUE} and dual-bound-secret`,
    });
    expect(redact("issue-c", { body: `${secret} and only-b-secret and dual-bound-secret` })).toEqual({
      body: `${secret} and only-b-secret and ${REDACTED_EVENT_VALUE}`,
    });
  });

  it("filters single-issue valuesForIssue SQL to rows with non-empty paperclipSecretRedactions arrays", async () => {
    const { registry, from } = fixture([]);
    expect(await registry.redactionValuesForIssue("company-1", "issue-a")).toEqual([]);
    const dialect = new PgDialect();
    const sourceSql = dialect.sqlToQuery(from.mock.calls[0]![0] as import("drizzle-orm").SQL);
    expect(sourceSql.sql).toContain("jsonb_typeof");
    expect(sourceSql.sql).toContain("jsonb_array_length");
    expect(sourceSql.sql.toLowerCase()).toContain("union all");
  });
});

describe("bounded task notification redaction", () => {
  beforeEach(() => { resolveVersion.mockClear(); });
  const entry = (id: number, value = secret) => ({ fingerprintSha256: `fixture-${id}`, material: { value } });
  const run = (id: number, entries = [entry(0)]) => ({ id: `run-${id}`, contextSnapshot: { paperclipSecretRedactions: entries } });
  function fixture(groups: unknown[][]) {
    const limit = vi.fn(async () => groups.shift() ?? []);
    const db = { select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) }) };
    return { registry: createRunSecretRedactionRegistry(db as unknown as Db), limit };
  }
  it.each([
    { name: "too many unique secrets", rows: Array.from({ length: 65 }, (_, id) => run(id, [entry(id)])) },
    { name: "too much encrypted material", rows: Array.from({ length: 8 }, (_, id) => run(id, [entry(id, "x".repeat(9000))])) },
    { name: "an oversized SQL-projected registry", rows: [{ id: "oversized", contextSnapshot: null }] },
  ])("rejects $name before resolving any secret", async ({ rows }) => {
    const { registry } = fixture([rows, []]);
    await expect(registry.redactForIssueNotification("company", "task", { body: secret })).rejects.toThrow("budget exceeded");
    expect(resolveVersion).not.toHaveBeenCalled();
  });
  it("bounds the union of legacy and current task histories", async () => {
    const { registry } = fixture([Array.from({ length: 65 }, (_, id) => run(id)), Array.from({ length: 64 }, (_, id) => run(id + 65))]);
    await expect(registry.redactForIssueNotification("company", "task", secret)).rejects.toThrow("budget exceeded");
    expect(resolveVersion).not.toHaveBeenCalled();
  });
  it("deduplicates overlapping histories and resolves repeated secrets once", async () => {
    const rows = Array.from({ length: 128 }, (_, id) => run(id));
    const { registry, limit } = fixture([rows, rows]);
    expect(await registry.redactForIssueNotification("company", "task", { body: secret })).toEqual({ body: REDACTED_EVENT_VALUE });
    expect(limit).toHaveBeenCalledTimes(2);
    expect(resolveVersion).toHaveBeenCalledTimes(1);
  });
});

describe("output secret store registerAndResolveAll", () => {
  beforeEach(() => {
    resolveVersion.mockClear();
    createSecret.mockClear();
  });

  it("registers new secrets and resolves prior secrets in a single transaction without decrypting newly registered values", async () => {
    const priorEntry = { fingerprintSha256: "prior-fp", material: { value: "prior-secret-val" } };
    let storedSnapshot: Record<string, unknown> = {
      paperclipOutputSecretRedactions: [priorEntry],
    };
    const topLevelSelect = vi.fn();
    const txUpdateSet = vi.fn((patch: { contextSnapshot: Record<string, unknown> }) => {
      storedSnapshot = patch.contextSnapshot;
      return { where: async () => [] };
    });
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => Promise.resolve([{ contextSnapshot: storedSnapshot }]),
          }),
        }),
      }),
      update: () => ({ set: txUpdateSet }),
    };
    const transaction = vi.fn(async (fn: (client: typeof tx) => Promise<void>) => fn(tx));
    const db = { select: topLevelSelect, transaction };

    const store = createRunOutputSecretStore(db as unknown as Db);
    const resolved = await store.registerAndResolveAll("company-1", "run-1", ["fresh-secret-a", "fresh-secret-b"]);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(topLevelSelect).not.toHaveBeenCalled();
    expect(createSecret).toHaveBeenCalledTimes(2);
    // Only the pre-existing entry needs decryption; newly provided values are already in memory.
    expect(resolveVersion).toHaveBeenCalledTimes(1);
    expect(resolved).toEqual(["prior-secret-val", "fresh-secret-a", "fresh-secret-b"]);
    expect(Array.isArray(storedSnapshot.paperclipOutputSecretRedactions)).toBe(true);
    expect((storedSnapshot.paperclipOutputSecretRedactions as unknown[]).length).toBe(3);
  });

  it("falls back to valuesForRun without opening a write transaction when given no new values", async () => {
    const priorEntry = { fingerprintSha256: "prior-fp", material: { value: "prior-only-secret" } };
    const transaction = vi.fn();
    const where = vi.fn(async () => [{ contextSnapshot: { paperclipOutputSecretRedactions: [priorEntry] } }]);
    const db = {
      transaction,
      select: () => ({ from: () => ({ where }) }),
    };

    const store = createRunOutputSecretStore(db as unknown as Db);
    const resolved = await store.registerAndResolveAll("company-1", "run-1", []);

    expect(transaction).not.toHaveBeenCalled();
    expect(where).toHaveBeenCalledTimes(1);
    expect(resolved).toEqual(["prior-only-secret"]);
  });
});
