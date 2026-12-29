// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthStatus } from "@/api/health";
import { queryKeys } from "@/lib/queryKeys";
import { useDeploymentHealth } from "./useDeploymentHealth";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let captured: HealthStatus | null = null;

function Harness() {
  captured = useDeploymentHealth();
  return null;
}

describe("useDeploymentHealth", () => {
  let container: HTMLDivElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    captured = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("reactively reads the existing health cache without making another request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const managedHealth: HealthStatus = {
      status: "ok",
      auth: {
        externalSignInUrl: "https://app.paperclip.app/v1/stacks/acme/entry-redirect",
        externalSignOutUrl: "/cloud/logout",
        providerLabel: "Paperclip Cloud",
      },
      features: {
        managedRuntime: true,
        companyCreation: { mode: "external", externalUrl: "https://app.paperclip.app/stacks/new" },
      },
    };
    queryClient.setQueryData<HealthStatus>(queryKeys.health, managedHealth);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>,
      );
    });

    expect(captured).toEqual(managedHealth);
    expect(fetch).not.toHaveBeenCalled();

    queryClient.setQueryData<HealthStatus>(queryKeys.health, { status: "ok" });
    await vi.waitFor(() => expect(captured).toEqual({ status: "ok" }));
    expect(fetch).not.toHaveBeenCalled();

    flushSync(() => root.unmount());
  });
});
