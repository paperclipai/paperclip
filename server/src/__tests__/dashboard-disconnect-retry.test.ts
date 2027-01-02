import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { dashboardService } from "../services/dashboard.js";

const { dashboardCounts } = vi.hoisted(() => ({ dashboardCounts: vi.fn() }));
vi.mock("../services/budgets.js", () => ({
  budgetService: () => ({ dashboardCounts }),
}));

const companyId = "00000000-0000-4000-8000-000000000001";
const dialect = new PgDialect();

function disconnected(code = "CONNECTION_CLOSED") {
  const cause = Object.assign(new Error(`write ${code}`), { code });
  return new Error("Failed query", { cause });
}

function fixture(failures: Error[] = [], options: {
  missingCompany?: boolean;
  companyGate?: Promise<void>;
  readFailures?: Record<string, Error[]>;
  activityFailures?: Error[];
} = {}) {
  const reads: string[] = [];
  const companyParameters: unknown[][] = [];
  const parameters = new Map<string, unknown[][]>();
  let companyAttempts = 0;
  const select = vi.fn(() => ({
    from(table: Parameters<typeof getTableName>[0]) {
      const name = getTableName(table);
      let condition: SQL | undefined;
      const query = {
        where(value: SQL) { condition = value; return query; },
        groupBy() { return query; },
        then(resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) {
          return Promise.resolve().then(async () => {
            reads.push(name);
            if (name === "companies" && options.companyGate) {
              await options.companyGate;
            }
            const attempts = parameters.get(name) ?? [];
            const failure = options.readFailures?.[name]?.[attempts.length];
            attempts.push(dialect.sqlToQuery(condition!).params);
            parameters.set(name, attempts);
            if (failure) throw failure;
            if (name === "companies") {
              companyParameters.push(dialect.sqlToQuery(condition!).params);
              const failure = failures[companyAttempts++];
              if (failure) throw failure;
              return options.missingCompany ? [] : [{ id: companyId, budgetMonthlyCents: 10_000 }];
            }
            if (name === "agents") return [{ status: "idle", count: 2 }];
            if (name === "issues") return [{ status: "in_progress", count: 1 }];
            if (name === "approvals") return [{ count: 3 }];
            if (name === "cost_events") return [{ monthSpend: 125 }];
            throw new Error(`Unexpected dashboard read: ${name}`);
          }).then(resolve, reject);
        },
      };
      return query;
    },
  }));
  const activityQueries: SQL[] = [];
  const execute = vi.fn(async (query: SQL) => {
    const failure = options.activityFailures?.[activityQueries.length];
    activityQueries.push(query);
    if (failure) throw failure;
    return [{ date: new Date().toISOString().slice(0, 10), status: "succeeded", count: 2 }];
  });
  const apiEquivalentRead = vi.fn(async () => []);
  const db = { select, execute: (query: SQL) => dialect.sqlToQuery(query).sql.includes("final_receipt") ? apiEquivalentRead() : execute(query) } as unknown as Db;
  return { service: dashboardService(db), reads, companyParameters, parameters, select, execute, apiEquivalentRead, activityQueries };
}

beforeEach(() => {
  dashboardCounts.mockReset().mockResolvedValue({
    activeIncidents: 0, pendingApprovalCount: 0, pausedAgentCount: 0, pausedProjectCount: 0,
  });
});

describe("dashboard read connection recovery", () => {
  it.each(["CONNECT_TIMEOUT", "CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED"])(
    "rebuilds the scoped company read after a nested %s cause", async (code) => {
      const test = fixture([disconnected(code)]);
      await expect(test.service.summary(companyId)).resolves.toMatchObject({
        companyId,
        agents: { active: 2 },
        tasks: { inProgress: 1 },
        costs: { monthSpendCents: 125, monthBudgetCents: 10_000 },
        pendingApprovals: 3,
      });
      expect(test.companyParameters).toEqual([[companyId], [companyId]]);
      expect(test.reads.filter((entry) => entry === "companies")).toHaveLength(2);
      expect(test.reads.filter((entry) => entry !== "companies").sort()).toEqual(["agents", "approvals", "cost_events", "issues"]);
      expect(test.execute).toHaveBeenCalledTimes(1);
      expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
    },
  );

  it("can replace two stale pooled connections within the existing retry budget", async () => {
    const test = fixture([disconnected(), disconnected()]);
    await expect(test.service.summary(companyId)).resolves.toMatchObject({ companyId });
    expect(test.companyParameters).toEqual([[companyId], [companyId], [companyId]]);
    expect(dashboardCounts).toHaveBeenCalledTimes(1);
  });

  it("propagates the final failure after three attempts without replaying sibling reads", async () => {
    const failures = [disconnected(), disconnected(), disconnected()];
    const test = fixture(failures);
    await expect(test.service.summary(companyId)).rejects.toBe(failures[2]);
    expect(test.reads.filter((entry) => entry === "companies")).toHaveLength(3);
    expect(test.reads.filter((entry) => entry !== "companies").sort()).toEqual(["agents", "approvals", "cost_events", "issues"]);
    expect(test.execute).toHaveBeenCalledTimes(1);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it.each([new Error("write CONNECTION_CLOSED"), disconnected("28P01"), disconnected("23505")])(
    "does not retry message-only, authentication, or constraint errors", async (error) => {
      const test = fixture([error]);
      await expect(test.service.summary(companyId)).rejects.toBe(error);
      expect(test.reads.filter((entry) => entry === "companies")).toHaveLength(1);
      expect(test.reads.filter((entry) => entry !== "companies").sort()).toEqual(["agents", "approvals", "cost_events", "issues"]);
      expect(test.execute).toHaveBeenCalledTimes(1);
      expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
    },
  );

  it("retains the missing-company error without retrying", async () => {
    const test = fixture([], { missingCompany: true });
    await expect(test.service.summary(companyId)).rejects.toMatchObject({ status: 404 });
    expect(test.reads.filter((entry) => entry === "companies")).toHaveLength(1);
    expect(test.reads.filter((entry) => entry !== "companies").sort()).toEqual(["agents", "approvals", "cost_events", "issues"]);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it("does not replay the budget counts query when it loses a connection", async () => {
    const error = disconnected();
    dashboardCounts.mockRejectedValue(error);
    const test = fixture();
    await expect(test.service.summary(companyId)).rejects.toBe(error);
    expect(test.companyParameters).toEqual([[companyId]]);
    expect(dashboardCounts).toHaveBeenCalledTimes(1);
  });

  const tables = ["companies", "agents", "issues", "approvals", "cost_events"];
  it.each(["agents", "issues", "approvals", "cost_events"])("retries only the failed %s read", async (table) => {
    const test = fixture([], { readFailures: { [table]: [disconnected()] } });
    await expect(test.service.summary(companyId)).resolves.toMatchObject({ companyId });
    for (const name of tables) {
      const expectedCount = name === table ? 2 : 1;
      expect(test.reads.filter((entry) => entry === name)).toHaveLength(expectedCount);
    }
    expect(test.select).toHaveBeenCalledTimes(tables.length + 1);
    const attempts = test.parameters.get(table)!;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toContain(companyId);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(test.execute).toHaveBeenCalledTimes(1);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it.each(["agents", "issues", "approvals", "cost_events"])("stops after the %s read exhausts its budget", async (table) => {
    const failures = [disconnected(), disconnected(), disconnected()];
    const test = fixture([], { readFailures: { [table]: failures } });
    await expect(test.service.summary(companyId)).rejects.toBe(failures[2]);
    expect(test.reads.filter((entry) => entry === table)).toHaveLength(3);
    for (const name of tables) {
      if (name !== table) {
        expect(test.reads.filter((entry) => entry === name)).toHaveLength(1);
      }
    }
    expect(test.execute).toHaveBeenCalledTimes(1);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it("rebuilds only the run activity query through two transient disconnects", async () => {
    const test = fixture([], { activityFailures: [disconnected(), disconnected()] });
    const result = await test.service.summary(companyId);
    expect(result.runActivity.at(-1)).toMatchObject({ succeeded: 2, total: 2 });
    expect(test.reads[0]).toBe("companies");
    expect(test.reads.slice(1).sort()).toEqual(["agents", "approvals", "cost_events", "issues"]);
    expect(test.select).toHaveBeenCalledTimes(tables.length);
    expect(test.execute).toHaveBeenCalledTimes(3);
    expect(new Set(test.activityQueries).size).toBe(3);
    const queries = test.activityQueries.map((query) => dialect.sqlToQuery(query));
    expect(queries[0].params).toContain(companyId);
    expect(queries[1]).toEqual(queries[0]);
    expect(queries[2]).toEqual(queries[0]);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it("propagates the last run activity failure after exhausting retries", async () => {
    const failures = [disconnected(), disconnected(), disconnected()];
    const test = fixture([], { activityFailures: failures });
    await expect(test.service.summary(companyId)).rejects.toBe(failures[2]);
    expect(test.reads[0]).toBe("companies");
    expect(test.reads.slice(1).sort()).toEqual(["agents", "approvals", "cost_events", "issues"]);
    expect(test.execute).toHaveBeenCalledTimes(3);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it.each(["agents", "activity"])("does not retry a non-transient %s error", async (read) => {
    const error = disconnected("42501");
    const test = fixture([], read === "agents"
      ? { readFailures: { agents: [error] } }
      : { activityFailures: [error] });
    await expect(test.service.summary(companyId)).rejects.toBe(error);
    expect(test.reads.filter((table) => table === "agents")).toHaveLength(1);
    expect(test.execute).toHaveBeenCalledTimes(1);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it("starts sibling summary reads concurrently with the companies lookup", async () => {
    let releaseCompany!: () => void;
    const companyGate = new Promise<void>((resolve) => {
      releaseCompany = resolve;
    });
    const test = fixture([], { companyGate });
    const pending = test.service.summary(companyId);
    await Promise.resolve();
    await Promise.resolve();
    expect(test.reads).toContain("companies");
    expect(test.reads).toContain("agents");
    expect(test.reads).toContain("issues");
    expect(test.reads).toContain("approvals");
    expect(test.reads).toContain("cost_events");
    expect(test.execute).toHaveBeenCalledTimes(1);
    expect(test.apiEquivalentRead).toHaveBeenCalledTimes(1);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
    releaseCompany();
    await expect(pending).resolves.toMatchObject({ companyId });
  });

  it("retries multiple concurrently disconnected sibling reads in a shared wave round", async () => {
    const test = fixture([], {
      readFailures: {
        agents: [disconnected()],
        issues: [disconnected()],
        approvals: [disconnected()],
      },
    });
    await expect(test.service.summary(companyId)).resolves.toMatchObject({
      companyId,
      agents: { active: 2 },
      tasks: { inProgress: 1 },
      pendingApprovals: 3,
    });
    expect(test.reads.filter((entry) => entry === "agents")).toHaveLength(2);
    expect(test.reads.filter((entry) => entry === "issues")).toHaveLength(2);
    expect(test.reads.filter((entry) => entry === "approvals")).toHaveLength(2);
    expect(test.reads.filter((entry) => entry === "companies")).toHaveLength(1);
    expect(test.reads.filter((entry) => entry === "cost_events")).toHaveLength(1);
    expect(test.execute).toHaveBeenCalledTimes(1);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it("prioritizes missing-company 404 and skips sibling retries when the company is absent", async () => {
    const test = fixture([], {
      missingCompany: true,
      readFailures: {
        agents: [disconnected("42501")],
        issues: [disconnected()],
      },
    });
    await expect(test.service.summary(companyId)).rejects.toMatchObject({ status: 404 });
    expect(test.reads.filter((entry) => entry === "issues")).toHaveLength(1);
  });

  it("short-circuits sibling retries when a non-retryable error fails the wave", async () => {
    const fatal = disconnected("42501");
    const test = fixture([], {
      readFailures: {
        agents: [fatal],
        issues: [disconnected()],
        approvals: [disconnected()],
      },
    });
    await expect(test.service.summary(companyId)).rejects.toBe(fatal);
    expect(test.reads.filter((entry) => entry === "issues")).toHaveLength(1);
    expect(test.reads.filter((entry) => entry === "approvals")).toHaveLength(1);
  });

  it("bounds persistent transient disconnects to two shared wave retry rounds without replaying budgetCounts", async () => {
    const outage = () => [disconnected(), disconnected(), disconnected()];
    const test = fixture(outage(), {
      readFailures: {
        agents: outage(),
        issues: outage(),
        approvals: outage(),
        cost_events: outage(),
      },
      activityFailures: outage(),
    });
    await expect(test.service.summary(companyId)).rejects.toThrow("Failed query");
    for (const name of tables) {
      expect(test.reads.filter((entry) => entry === name)).toHaveLength(3);
    }
    expect(test.execute).toHaveBeenCalledTimes(3);
    expect(dashboardCounts).toHaveBeenCalledExactlyOnceWith(companyId);
  });

  it("skips sibling retries when budget counts already rejected and company succeeded", async () => {
    const budgetError = disconnected();
    dashboardCounts.mockRejectedValue(budgetError);
    const agentError = disconnected();
    const test = fixture([], {
      readFailures: {
        agents: [agentError],
        issues: [disconnected()],
      },
    });
    await expect(test.service.summary(companyId)).rejects.toBe(agentError);
    expect(test.reads.filter((entry) => entry === "companies")).toHaveLength(1);
    expect(test.reads.filter((entry) => entry === "agents")).toHaveLength(1);
    expect(test.reads.filter((entry) => entry === "issues")).toHaveLength(1);
    expect(dashboardCounts).toHaveBeenCalledTimes(1);
  });

  it("retries only the company lookup for 404 priority when budget counts rejected", async () => {
    dashboardCounts.mockRejectedValue(disconnected());
    const test = fixture([disconnected()], {
      missingCompany: true,
      readFailures: {
        agents: [disconnected()],
        issues: [disconnected()],
      },
    });
    await expect(test.service.summary(companyId)).rejects.toMatchObject({ status: 404 });
    expect(test.reads.filter((entry) => entry === "companies")).toHaveLength(2);
    expect(test.reads.filter((entry) => entry === "agents")).toHaveLength(1);
    expect(test.reads.filter((entry) => entry === "issues")).toHaveLength(1);
    expect(dashboardCounts).toHaveBeenCalledTimes(1);
  });

});
