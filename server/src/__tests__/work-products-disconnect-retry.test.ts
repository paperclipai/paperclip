import { getTableName } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { workProductService } from "../services/work-products.ts";

const issueId = "00000000-0000-4000-8000-000000000003";
const runtimeServiceId = "00000000-0000-4000-8000-000000000004";

function disconnected(code = "CONNECT_TIMEOUT") {
  return new Error("Failed query", {
    cause: Object.assign(new Error(`write ${code} undefined:undefined`), { code }),
  });
}

function workProductRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-15T00:00:00.000Z");
  return {
    id: "work-product-1",
    companyId: "company-1",
    projectId: null,
    issueId,
    executionWorkspaceId: null,
    runtimeServiceId: null,
    type: "pull_request",
    provider: "github",
    externalId: null,
    title: "PR 1",
    url: "https://example.com/pr/1",
    status: "open",
    reviewState: "draft",
    isPrimary: true,
    healthStatus: "unknown",
    summary: null,
    metadata: null,
    sourceTrust: null,
    createdByRunId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function fixture(options: {
  failures?: Record<string, Error[]>;
  rows?: Array<{
    product: Record<string, unknown>;
    runtimeService: {
      id: string;
      url: string | null;
      status: string;
      healthStatus: string;
    } | null;
  }>;
} = {}) {
  const attempts: string[] = [];
  const select = vi.fn(() => ({
    from(table: Parameters<typeof getTableName>[0]) {
      const name = getTableName(table);
      let result: Promise<unknown[]> | undefined;
      const query = {
        leftJoin() { return query; },
        where() { return query; },
        orderBy() { return query; },
        then(resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) {
          // A failed query object stays failed. Recovery must build another one.
          result ??= Promise.resolve().then(() => {
            const attempt = attempts.filter((read) => read === name).length;
            attempts.push(name);
            const error = options.failures?.[name]?.[attempt];
            if (error) throw error;
            if (name === "issue_work_products") {
              return options.rows ?? [{ product: workProductRow(), runtimeService: null }];
            }
            throw new Error(`Unexpected read: ${name}`);
          });
          return result.then(resolve, reject);
        },
      };
      return query;
    },
  }));
  const db = { select } as unknown as Db;
  const service = workProductService(db, {
    resolvePullRequestDetails: vi.fn(),
    resolveCommitDetails: vi.fn(),
  });
  return { service, attempts };
}

describe("work product list connection recovery", () => {
  it.each(["CONNECT_TIMEOUT", "CONNECTION_CLOSED", "ECONNRESET"])(
    "replays the read-only issue work-product list after %s",
    async (code) => {
      const test = fixture({ failures: { issue_work_products: [disconnected(code)] } });

      const products = await test.service.listForIssue(issueId);

      expect(products.map((product) => product.id)).toEqual(["work-product-1"]);
      expect(test.attempts).toEqual(["issue_work_products", "issue_work_products"]);
    },
  );

  it("replays the joined runtime-service read after a dropped connection", async () => {
    const test = fixture({
      rows: [
        {
          product: workProductRow({
            type: "runtime_service",
            runtimeServiceId,
            status: "active",
            healthStatus: "unhealthy",
          }),
          runtimeService: {
            id: runtimeServiceId,
            url: "http://localhost:3000",
            status: "running",
            healthStatus: "healthy",
          },
        },
      ],
      failures: { issue_work_products: [disconnected("CONNECTION_CLOSED")] },
    });

    const products = await test.service.listForIssue(issueId);

    expect(products[0]).toMatchObject({ status: "active", healthStatus: "healthy", url: "http://localhost:3000" });
    expect(test.attempts).toEqual(["issue_work_products", "issue_work_products"]);
  });

  it("propagates the connection failure once the replay budget is spent", async () => {
    const failure = disconnected();
    const test = fixture({ failures: { issue_work_products: [failure, failure, failure] } });

    await expect(test.service.listForIssue(issueId)).rejects.toBe(failure);
    expect(test.attempts).toHaveLength(3);
  });

  it("does not replay a non-connection failure", async () => {
    const failure = new Error("Failed query", { cause: Object.assign(new Error("syntax error"), { code: "42601" }) });
    const test = fixture({ failures: { issue_work_products: [failure] } });

    await expect(test.service.listForIssue(issueId)).rejects.toBe(failure);
    expect(test.attempts).toEqual(["issue_work_products"]);
  });
});
