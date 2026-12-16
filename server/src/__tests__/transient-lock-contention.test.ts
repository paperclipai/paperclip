import { describe, expect, it } from "vitest";
import { retryDeadlockVictim } from "../services/transient-lock-contention.ts";

function postgresFailure(code: string) {
  return Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("postgres"), { code }) });
}

describe("retryDeadlockVictim", () => {
  it("runs a deadlock victim again and returns the later result", async () => {
    const attempts: number[] = [];
    const result = await retryDeadlockVictim(async (attempt) => {
      attempts.push(attempt);
      if (attempt === 1) throw postgresFailure("40P01");
      return "committed";
    });
    expect(result).toBe("committed");
    expect(attempts).toEqual([1, 2]);
  });

  it("does not retry other database errors", async () => {
    let calls = 0;
    await expect(retryDeadlockVictim(async () => {
      calls += 1;
      throw postgresFailure("55P03");
    })).rejects.toThrow("Failed query");
    expect(calls).toBe(1);
  });

  it("stops after the attempt limit", async () => {
    let calls = 0;
    await expect(retryDeadlockVictim(async () => {
      calls += 1;
      throw postgresFailure("40P01");
    }, 2)).rejects.toThrow("Failed query");
    expect(calls).toBe(2);
  });
});
