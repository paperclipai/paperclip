// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";
import { queryKeys } from "@/lib/queryKeys";
import {
  resolveDottasRightTaskEnabled,
  useDottasRightTaskEnabled,
} from "./useDottasRightTaskEnabled";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  const { enabled, loaded } = useDottasRightTaskEnabled();
  return <div data-enabled={String(enabled)} data-loaded={String(loaded)} />;
}

describe("useDottasRightTaskEnabled", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("defaults off and enables only when explicitly true", () => {
    expect(resolveDottasRightTaskEnabled(undefined)).toBe(false);
    expect(resolveDottasRightTaskEnabled(null)).toBe(false);
    expect(resolveDottasRightTaskEnabled({})).toBe(false);
    expect(resolveDottasRightTaskEnabled({ enableDottasRightTask: false })).toBe(false);
    expect(resolveDottasRightTaskEnabled({ enableDottasRightTask: true })).toBe(true);
  });

  it("resolves safely to false without a QueryClientProvider", async () => {
    await act(async () => root.render(<Probe />));
    const el = container.firstElementChild!;
    expect(el.getAttribute("data-enabled")).toBe("false");
    expect(el.getAttribute("data-loaded")).toBe("true");
  });

  it("reflects the cached experimental setting from QueryClient", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableDottasRightTask: true });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      ),
    );
    expect(container.firstElementChild?.getAttribute("data-enabled")).toBe("true");
    const observer = client.getQueryCache().find({ queryKey: experimentalSettingsQueryOptions.queryKey })?.observers[0];
    expect(observer?.options.staleTime).toBe(experimentalSettingsQueryOptions.staleTime);
    expect(observer?.options.refetchOnWindowFocus).toBe(experimentalSettingsQueryOptions.refetchOnWindowFocus);
    client.clear();
  });
});
