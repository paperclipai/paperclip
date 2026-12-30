import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  isCloudPinnedPrimaryCompany,
  notifyCloudOfPrimaryCompanyBrandingChange,
  notifyCloudOfPrimaryCompanyLifecycleChange,
} from "../services/cloud-lifecycle-sync.js";
import { cloudTenantPrimaryCompanyId } from "../services/cloud-instance.js";

const STACK_ID = "stack-lifecycle-sync";
const PRIMARY_ID = cloudTenantPrimaryCompanyId(STACK_ID);

const CLOUD_ENV = {
  PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-test",
  PAPERCLIP_CLOUD_STACK_ID: STACK_ID,
  PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
} as NodeJS.ProcessEnv;

describe("isCloudPinnedPrimaryCompany", () => {
  it("matches only the derived primary company of a cloud-managed instance", () => {
    expect(isCloudPinnedPrimaryCompany(PRIMARY_ID, CLOUD_ENV)).toBe(true);
    expect(isCloudPinnedPrimaryCompany("some-other-company", CLOUD_ENV)).toBe(false);
    // Self-hosted: no cloud signal, never primary.
    expect(isCloudPinnedPrimaryCompany(PRIMARY_ID, {} as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("notifyCloudOfPrimaryCompanyLifecycleChange", () => {
  it("rings the harness doorbell with the tenant token and stack id", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ outcome: "archived" }), { status: 200 }));
    await notifyCloudOfPrimaryCompanyLifecycleChange(PRIMARY_ID, {
      env: CLOUD_ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://cloud.example.test/v1/tenant/lifecycle-changed");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer tenant-token-test");
    expect(headers.get("x-paperclip-cloud-stack-id")).toBe(STACK_ID);
  });

  it("also presents this workspace's own server credential when Cloud issued one", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    await notifyCloudOfPrimaryCompanyLifecycleChange(PRIMARY_ID, {
      env: { ...CLOUD_ENV, PAPERCLIP_CLOUD_TENANT_STACK_TOKEN: "stack-credential-test" } as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer tenant-token-test");
    expect(headers.get("x-paperclip-cloud-tenant-stack-token")).toBe("stack-credential-test");
    expect(headers.get("x-paperclip-cloud-stack-id")).toBe(STACK_ID);
    expect(init.redirect).toBe("error");
  });

  it("rings with the workspace credential alone and never follows a redirect with it", async () => {
    const reachedOther: string[] = [];
    const other = createServer((req, res) => {
      reachedOther.push(String(req.headers["x-paperclip-cloud-tenant-stack-token"] ?? "none"));
      res.end("{}");
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    const received: Array<Record<string, string | string[] | undefined>> = [];
    const cloud = createServer((req, res) => {
      received.push(req.headers);
      res.writeHead(307, { location: `${otherOrigin}/v1/tenant/lifecycle-changed` });
      res.end();
    });
    await new Promise<void>((resolve) => cloud.listen(0, "127.0.0.1", resolve));
    try {
      await notifyCloudOfPrimaryCompanyLifecycleChange(PRIMARY_ID, {
        env: {
          PAPERCLIP_CLOUD_TENANT_STACK_TOKEN: "stack-credential-test",
          PAPERCLIP_CLOUD_STACK_ID: STACK_ID,
          PAPERCLIP_CLOUD_API_ORIGIN: `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`,
        } as NodeJS.ProcessEnv,
        fetchImpl: fetch,
        sleep: async () => {},
      });
      expect(received.length).toBeGreaterThan(0);
      expect(received[0]!.authorization).toBe("Bearer stack-credential-test");
      expect(received[0]!["x-paperclip-cloud-tenant-stack-token"]).toBe("stack-credential-test");
      expect(reachedOther).toEqual([]);
    } finally {
      other.close();
      cloud.close();
    }
  });

  it("is a silent no-op for non-primary companies and incomplete cloud metadata", async () => {
    const fetchImpl = vi.fn();
    await notifyCloudOfPrimaryCompanyLifecycleChange("some-other-company", {
      env: CLOUD_ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await notifyCloudOfPrimaryCompanyLifecycleChange(PRIMARY_ID, {
      env: { ...CLOUD_ENV, PAPERCLIP_CLOUD_API_ORIGIN: undefined } as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await notifyCloudOfPrimaryCompanyLifecycleChange(PRIMARY_ID, {
      env: {} as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("retries transient failures a bounded number of times and never throws", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const sleeps: number[] = [];
    await expect(
      notifyCloudOfPrimaryCompanyLifecycleChange(PRIMARY_ID, {
        env: CLOUD_ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([2_000, 10_000]);
  });

  it("does not retry once the harness answered, even non-2xx", async () => {
    // Any answer means the harness heard the ring; it does its own
    // verified read-back, so a 4xx outcome is final.
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: "stack_not_found" }), { status: 404 }));
    await notifyCloudOfPrimaryCompanyLifecycleChange(PRIMARY_ID, {
      env: CLOUD_ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {
        throw new Error("must not sleep");
      },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("notifyCloudOfPrimaryCompanyBrandingChange", () => {
  it("rings the branding-changed doorbell with the tenant token and stack id", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ synced: true }), { status: 200 }));
    await notifyCloudOfPrimaryCompanyBrandingChange(PRIMARY_ID, {
      env: CLOUD_ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://cloud.example.test/v1/tenant/branding-changed");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer tenant-token-test");
    expect(headers.get("x-paperclip-cloud-stack-id")).toBe(STACK_ID);
  });

  it("is a silent no-op for non-primary companies and self-hosted instances", async () => {
    const fetchImpl = vi.fn();
    await notifyCloudOfPrimaryCompanyBrandingChange("other-company", {
      env: CLOUD_ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await notifyCloudOfPrimaryCompanyBrandingChange(PRIMARY_ID, {
      env: {} as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
