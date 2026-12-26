// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { providerToolIconsApi } from "@/api/provider-tool-icons";
import { queryKeys } from "@/lib/queryKeys";
import { directAppToolName, type ProviderToolIconEntry } from "@paperclipai/shared";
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

it("indexes a 500-entry icon list in one linear pass and serves repeated lookups without rescanning", () => {
  const entryCount = 500;
  const collidingDigest = "ffffffffffff";
  const revisionDigest = "a".repeat(64);
  let indexedReads = 0;
  let nativeNameReads = 0;

  const expectedMeta: Array<{
    gatewayToolName: string;
    nativeToolName?: string;
    digest?: string;
    collidesDigest: boolean;
    icons: Array<{ src: string }>;
  }> = [];

  const rawEntries: ProviderToolIconEntry[] = Array.from({ length: entryCount }, (_, index) => {
    const gatewayToolName = `mcp.app-${index.toString(16).padStart(8, "0")}:tool-${index}`;
    const icons = [{ src: `https://cdn.example.com/tool-${index}.png` }];
    const isGatewayOnly = index === entryCount - 3;
    const collidesDigest = index >= entryCount - 2;
    const digest = isGatewayOnly
      ? undefined
      : collidesDigest
        ? collidingDigest
        : index.toString(16).padStart(12, "0");
    const nativeToolName = isGatewayOnly
      ? undefined
      : collidesDigest
        ? `app_mcp_app_galle_${index === entryCount - 2 ? "create" : "update"}_pull_request_${collidingDigest}`
        : `app_mcp_app_galle_action_${String(index).padStart(4, "0")}_tool_${digest}`;

    expectedMeta.push({ gatewayToolName, nativeToolName, digest, collidesDigest, icons });

    const entry: ProviderToolIconEntry = { gatewayToolName, icons };
    Object.defineProperty(entry, "nativeToolName", {
      enumerable: true,
      get() {
        nativeNameReads += 1;
        if (nativeNameReads > entryCount) {
          throw new Error(`Exceeded linear nativeToolName read bound (${nativeNameReads} > ${entryCount})`);
        }
        return nativeToolName;
      },
    });
    return entry;
  });

  const countedEntries = new Proxy(rawEntries, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        indexedReads += 1;
        if (indexedReads > entryCount) {
          throw new Error(`Exceeded single-pass entry read bound (${indexedReads} > ${entryCount})`);
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const lookup = providerToolIconLookup(countedEntries);
  expect(indexedReads).toBe(entryCount);
  expect(nativeNameReads).toBe(entryCount);

  for (const [index, item] of expectedMeta.entries()) {
    expect(lookup(item.gatewayToolName.toUpperCase())).toEqual(item.icons);
    if (!item.nativeToolName || !item.digest) {
      expect(lookup(`${item.gatewayToolName}-deadbeef`)).toEqual(item.icons);
      continue;
    }

    expect(item.nativeToolName.length).toBeLessThanOrEqual(50);
    expect(lookup(`mcp_paperclip_${item.nativeToolName}`)).toEqual(item.icons);

    const liveRevisionName = directAppToolName(item.nativeToolName, revisionDigest);
    expect(liveRevisionName.length).toBeLessThanOrEqual(50);
    expect(`mcp_paperclip_${liveRevisionName}`.length).toBeLessThanOrEqual(64);
    expect(lookup(`mcp_paperclip_${liveRevisionName}`)).toEqual(item.icons);

    const legacyLongName = `mcp__paperclip__app_legacy_long_application_key_action_name_${index}_${item.digest}`;
    if (item.collidesDigest) {
      expect(lookup(legacyLongName)).toBeNull();
    } else {
      expect(lookup(legacyLongName)).toEqual(item.icons);
    }
  }

  expect(indexedReads).toBe(entryCount);
  expect(nativeNameReads).toBe(entryCount);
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
