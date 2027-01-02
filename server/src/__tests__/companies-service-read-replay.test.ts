import { describe, expect, it } from "vitest";
import { companyService } from "../services/companies.js";

const companyId = "33333333-3333-4333-8333-333333333333";
const row = {
  id: companyId, name: "Replay", status: "active", pauseReason: null, logoAssetId: null, spentMonthlyCents: "125",
};
const epipe = () => new Error("Failed query: select \"companies\".\"id\", … from \"companies\" left join \"company_logos\" …", {
  cause: Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" }),
});

/** Each company read builds `select().from().leftJoin()` and is awaited with or without `.where()`. */
function createDbStub(failures: Error[]) {
  const pending = [...failures];
  let attempts = 0;
  const settle = () => {
    attempts += 1;
    const failure = pending.shift();
    return failure ? Promise.reject(failure) : Promise.resolve([row]);
  };
  const query = {
    where: () => ({ then: (resolve: never, reject: never) => settle().then(resolve, reject) }),
    then: (resolve: never, reject: never) => settle().then(resolve, reject),
  };
  const db = { select: () => ({ from: () => ({ leftJoin: () => query }) }) };
  return { db: db as never, attempts: () => attempts };
}

describe("companyService company reads", () => {
  it("replays the company list after a pooled socket drops", async () => {
    // Sentry PAPERCLIP-BACKEND-DE: postgres.js failed the list query with `write EPIPE`.
    const stub = createDbStub([epipe()]);
    const companies = await companyService(stub.db).list();
    expect(companies).toEqual([expect.objectContaining({ id: companyId, spentMonthlyCents: 125 })]);
    expect(stub.attempts()).toBe(2);
  });

  it("replays the single-company and by-id reads after a pooled socket drops", async () => {
    const single = createDbStub([epipe()]);
    expect(await companyService(single.db).getById(companyId)).toMatchObject({ id: companyId });
    expect(single.attempts()).toBe(2);

    const byIds = createDbStub([epipe()]);
    expect(await companyService(byIds.db).listByIds([companyId])).toHaveLength(1);
    expect(byIds.attempts()).toBe(2);
  });

  it("does not replay a non-connection failure", async () => {
    const stub = createDbStub([new Error("Failed query", { cause: Object.assign(new Error("syntax"), { code: "42601" }) })]);
    await expect(companyService(stub.db).list()).rejects.toThrow("Failed query");
    expect(stub.attempts()).toBe(1);
  });
});
