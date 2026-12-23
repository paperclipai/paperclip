// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { providerToolIconsApi } from "@/api/provider-tool-icons";
import { queryKeys } from "@/lib/queryKeys";
import { directAppToolName } from "@paperclipai/shared";
import { providerToolIconLookup, ProviderToolIconsProvider, useProviderToolIcons } from "./ProviderToolIcon";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

vi.mock("@/api/provider-tool-icons", () => ({
  providerToolIconsApi: {
    list: vi.fn(),
  },
}));

function IconConsumer({ toolName }: { toolName: string }) {
  const icons = useProviderToolIcons(toolName);
  return <div data-testid="icon-src">{icons?.[0]?.src ?? "none"}</div>;
}

it("finds provider icons for legacy names and each live operation revision", () => {
  const nativeToolName = "app_mcp_app_galle_create_pull_request_1234567890ab";
  const legacyNativeToolName = "app_long_application_key_action_name_with_a_long_suffix_1234567890ab";
  const legacyDirectToolName = "app_p_gallery_gith_create_pull_request_1234567890ab_vaaaaaaaaaaaa";
  const icons = [{ src: "https://cdn.example.com/linear.png" }];
  const lookup = providerToolIconLookup([{ gatewayToolName: "mcp.linear-1234abcd:list-issues", nativeToolName, icons }]);
  expect(lookup(nativeToolName)).toEqual(icons);
  expect(lookup("mcp_paperclip_" + nativeToolName)).toEqual(icons);
  expect(lookup("mcp__paperclip__" + legacyNativeToolName)).toEqual(icons);
  expect(lookup("mcp__paperclip__" + legacyDirectToolName)).toEqual(icons);
  expect(lookup("mcp__paperclip__app_other_tool_1234567890ac")).toBeNull();
  for (const revision of ["a", "b"]) {
    const name = directAppToolName(nativeToolName, revision.repeat(64));
    expect(name.length).toBeLessThanOrEqual(50);
    expect(("mcp_paperclip_" + name).length).toBeLessThanOrEqual(64);
    expect(lookup("mcp__paperclip__" + name)).toEqual(icons);
    expect(lookup("mcp_paperclip_" + name)).toEqual(icons);
  }
});

describe("ProviderToolIconsProvider", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    vi.mocked(providerToolIconsApi.list).mockResolvedValue({
      icons: [
        {
          gatewayToolName: "mcp.linear-1234abcd:list-issues",
          nativeToolName: "app_linear_1234567890ab",
          icons: [{ src: "https://cdn.example.com/linear.png" }],
        },
      ],
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    document.body.innerHTML = "";
    vi.resetAllMocks();
  });

  it("loads provider tool icons once and disables refetchOnWindowFocus", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          refetchOnWindowFocus: true,
        },
      },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderToolIconsProvider companyId="company-1">
            <IconConsumer toolName="mcp.linear-1234abcd:list-issues" />
          </ProviderToolIconsProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="icon-src"]')?.textContent).toBe("https://cdn.example.com/linear.png");
    });
    expect(providerToolIconsApi.list).toHaveBeenCalledTimes(1);

    // Mark the query stale and simulate a window focus event; refetchOnWindowFocus: false must suppress refetching.
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.tools.providerIcons("company-1"), refetchType: "none" });
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await Promise.resolve();
    });

    expect(providerToolIconsApi.list).toHaveBeenCalledTimes(1);
  });
});
