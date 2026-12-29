import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import * as identity from "./cloud-runtime-identity.js";
import {
  beginCloudBootstrapBackgroundHold,
  createCloudWarmStandby,
  isCloudBootstrapBackgroundHeld,
  isHeldCloudStandbyCompany,
  seedCloudStandbyCompanyInBackground,
} from "./cloud-warm-standby.js";
import { cloudStandbyCompanySeed } from "./cloud-standby-company.js";

const env = {
  PAPERCLIP_CLOUD_WARM_STANDBY: "1",
  PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "test-token",
  PAPERCLIP_CLOUD_STACK_ID: "stack-test",
  PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS: "test-keys",
};
function database(rows: unknown[] = [], members: unknown[] = []) {
  const limit = vi.fn().mockResolvedValue(rows);
  const memberLimit = vi.fn().mockResolvedValue(members);
  const select = vi.fn(() => ({ from: () => ({ limit, where: () => ({ limit: memberLimit }) }) }));
  return { db: { select } as unknown as Db, select, limit, memberLimit };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Cloud warm standby", () => {
  it.each([
    {},
    { ...env, PAPERCLIP_CLOUD_WARM_STANDBY: "0" },
    { ...env, PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: undefined },
    { ...env, PAPERCLIP_CLOUD_STACK_ID: undefined },
    { ...env, PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS: undefined },
  ])("leaves ordinary or incomplete configurations active without querying", async (config) => {
    const { db, select } = database();
    expect((await createCloudWarmStandby(db, config))()).toBe(false);
    expect(select).not.toHaveBeenCalled();
  });

  it("protects existing company data even when the marker is set", async () => {
    const { db } = database([{ id: "company-test" }]);
    expect((await createCloudWarmStandby(db, env))()).toBe(false);
  });

  it("stands by when the only company is its own untouched standby company", async () => {
    vi.spyOn(identity, "getCloudRuntimeIdentity").mockReturnValue(null);
    const { db, memberLimit } = database([cloudStandbyCompanySeed(env.PAPERCLIP_CLOUD_STACK_ID)]);
    expect((await createCloudWarmStandby(db, env))()).toBe(true);
    expect(memberLimit).toHaveBeenCalledOnce();
  });

  it.each([
    ["a member", [cloudStandbyCompanySeed(env.PAPERCLIP_CLOUD_STACK_ID)], [{ id: "membership-test" }]],
    ["a claimed name", [{ ...cloudStandbyCompanySeed(env.PAPERCLIP_CLOUD_STACK_ID), name: "Acme Robotics" }], []],
    ["another stack's placeholders", [cloudStandbyCompanySeed("stack-other")], []],
    ["a second company", [cloudStandbyCompanySeed(env.PAPERCLIP_CLOUD_STACK_ID), { id: "company-test" }], []],
  ])("treats the standby company with %s as tenant data", async (_case, rows, members) => {
    vi.spyOn(identity, "getCloudRuntimeIdentity").mockReturnValue(null);
    const { db } = database(rows, members);
    expect((await createCloudWarmStandby(db, env))()).toBe(false);
  });

  it("never mistakes a failed empty-database check for standby", async () => {
    const { db, limit } = database();
    limit.mockRejectedValue(new Error("database unavailable"));
    await expect(createCloudWarmStandby(db, env)).rejects.toThrow("database unavailable");
  });

  it("checks emptiness once and exits standby monotonically on the matching committed claim", async () => {
    const getter = vi.spyOn(identity, "getCloudRuntimeIdentity").mockReturnValue(null);
    const { db, select } = database();
    const isStandby = await createCloudWarmStandby(db, env);
    for (let i = 0; i < 100; i++) expect(isStandby()).toBe(true);
    expect(select).toHaveBeenCalledOnce();
    const claimed = { stackId: "stack-other" } as identity.CloudRuntimeIdentitySnapshot;
    getter.mockReturnValue(claimed);
    expect(isStandby()).toBe(true);
    getter.mockReturnValue({ ...claimed, stackId: env.PAPERCLIP_CLOUD_STACK_ID });
    expect(isStandby()).toBe(false);
    getter.mockReturnValue(null);
    expect(isStandby()).toBe(false);
    expect(select).toHaveBeenCalledOnce();
  });

  it("starts active after a persisted identity is restored, even with no companies", async () => {
    vi.spyOn(identity, "getCloudRuntimeIdentity").mockReturnValue({ stackId: env.PAPERCLIP_CLOUD_STACK_ID } as identity.CloudRuntimeIdentitySnapshot);
    const { db, select } = database();
    expect((await createCloudWarmStandby(db, env))()).toBe(false);
    expect(select).not.toHaveBeenCalled();
  });

  it("ref-counts bootstrap background holds, releases idempotently, and auto-expires on safety timeout", () => {
    vi.useFakeTimers();
    expect(isCloudBootstrapBackgroundHeld()).toBe(false);
    const releaseFirst = beginCloudBootstrapBackgroundHold(5_000);
    const releaseSecond = beginCloudBootstrapBackgroundHold(10_000);
    expect(isCloudBootstrapBackgroundHeld()).toBe(true);

    releaseFirst();
    releaseFirst();
    expect(isCloudBootstrapBackgroundHeld()).toBe(true);

    vi.advanceTimersByTime(9_999);
    expect(isCloudBootstrapBackgroundHeld()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isCloudBootstrapBackgroundHeld()).toBe(false);

    // Extra release after timeout expiry must not underflow.
    releaseSecond();
    expect(isCloudBootstrapBackgroundHeld()).toBe(false);
  });
});

describe("Cloud warm-standby company seed", () => {
  const db = {} as Db;

  it("leaves an ordinary instance's startup untouched", async () => {
    const seed = vi.fn().mockResolvedValue(true);
    await seedCloudStandbyCompanyInBackground(db, () => false, vi.fn(), env, seed);
    expect(seed).not.toHaveBeenCalled();
  });

  it("creates this stack's company while the instance stands by", async () => {
    const seed = vi.fn().mockResolvedValue(true);
    const onError = vi.fn();
    await seedCloudStandbyCompanyInBackground(db, () => true, onError, env, seed);
    expect(seed).toHaveBeenCalledWith(db, env.PAPERCLIP_CLOUD_STACK_ID);
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports a failed seed without failing startup", async () => {
    const failure = new Error("database unavailable");
    const onError = vi.fn();
    await expect(seedCloudStandbyCompanyInBackground(db, () => true, onError, env, () => Promise.reject(failure)))
      .resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(failure);
  });
});

describe("Cloud warm-standby held company", () => {
  it("holds only this stack's company, and only while the instance stands by", () => {
    let standby = true;
    const held = isHeldCloudStandbyCompany(() => standby, env);
    const own = cloudStandbyCompanySeed(env.PAPERCLIP_CLOUD_STACK_ID).id;
    expect(held(own)).toBe(true);
    expect(held(cloudStandbyCompanySeed("stack-other").id)).toBe(false);
    standby = false;
    expect(held(own)).toBe(false);
    expect(isHeldCloudStandbyCompany(() => true, {})(own)).toBe(false);
  });
});
