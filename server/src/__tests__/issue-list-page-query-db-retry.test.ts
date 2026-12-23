import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue list replay tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Db = ReturnType<typeof createDb>;

/**
 * The shape of the hosted failure: Drizzle wraps the error that postgres.js
 * received when the TCP connect failed on every resolved database address.
 * Node rejects that connect with an AggregateError that carries the first
 * attempt's code.
 */
function connectTimeout(): Error {
  const connect = Object.assign(
    new AggregateError(
      [
        Object.assign(new Error("connect ETIMEDOUT 192.0.2.10:5432"), { code: "ETIMEDOUT" }),
        Object.assign(new Error("connect ENETUNREACH 2001:db8::10:5432 - Local (:::0)"), { code: "ENETUNREACH" }),
      ],
      "",
    ),
    { code: "ETIMEDOUT" },
  );
  return new Error(
    'Failed query: select case when "issues"."assignee_agent_id" is null then null else (...) end, "id", "company_id" from "issues"',
    { cause: connect },
  );
}

/**
 * Wraps the database so that the issue list page query (the select with the
 * full list projection) fails while `fail(attempt)` returns an error. Every
 * other read goes to the real database.
 */
function withFailingPageQuery(db: Db, fail: (attempt: number) => Error | null, extra: Record<string, unknown> = {}) {
  const state = { pageQueryAttempts: 0 };
  const wrapSelect = (select: (...args: unknown[]) => any) => (...args: unknown[]) => {
    const builder = select(...args);
    const fields = args.at(-1);
    if (!fields || typeof fields !== "object" || !("descriptionTruncated" in fields)) return builder;
    const from = builder.from.bind(builder);
    builder.from = (...fromArgs: unknown[]) => {
      const query = from(...fromArgs);
      const execute = query.execute.bind(query);
      query.execute = (...executeArgs: unknown[]) => {
        state.pageQueryAttempts += 1;
        const error = fail(state.pageQueryAttempts);
        return error ? Promise.reject(error) : execute(...executeArgs);
      };
      return query;
    };
    return builder;
  };
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "select" || prop === "selectDistinctOn") {
        return wrapSelect((target as any)[prop].bind(target));
      }
      if (typeof prop === "string" && prop in extra) return extra[prop];
      return Reflect.get(target, prop, receiver);
    },
  });
  return { db: wrapped as Db, state };
}

describeEmbeddedPostgres("issueService.list after a database connect timeout", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-list-db-retry-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedIssue() {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Existing issue",
      status: "todo",
      priority: "medium",
    });
    return { companyId, issueId };
  }

  for (const listProjection of [undefined, "compact"] as const) {
    it(`replays the read-only page query (listProjection: ${listProjection ?? "full"})`, async () => {
      const { companyId, issueId } = await seedIssue();
      const failing = withFailingPageQuery(db, (attempt) => (attempt === 1 ? connectTimeout() : null));

      const rows = await issueService(failing.db).list(companyId, listProjection ? { listProjection } : {});

      expect(rows.map((row) => row.id)).toEqual([issueId]);
      expect(failing.state.pageQueryAttempts).toBe(2);
    });
  }

  it("still fails after three attempts when the connect failure persists", async () => {
    const { companyId } = await seedIssue();
    const failing = withFailingPageQuery(db, () => connectTimeout());

    await expect(issueService(failing.db).list(companyId)).rejects.toThrow(/Failed query: select case when/);
    expect(failing.state.pageQueryAttempts).toBe(3);
  });

  it("does not replay a failure that is not a connection failure", async () => {
    const { companyId } = await seedIssue();
    const failing = withFailingPageQuery(db, () => new Error('column "conversation_state" does not exist'));

    await expect(issueService(failing.db).list(companyId)).rejects.toThrow(/does not exist/);
    expect(failing.state.pageQueryAttempts).toBe(1);
  });

  it("does not replay on a transaction handle", async () => {
    const { companyId } = await seedIssue();
    const failing = withFailingPageQuery(db, () => connectTimeout(), { rollback: () => undefined });

    await expect(issueService(failing.db).list(companyId)).rejects.toThrow(/Failed query: select case when/);
    expect(failing.state.pageQueryAttempts).toBe(1);
  });
});
