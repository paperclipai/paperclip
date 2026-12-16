// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { agentAvatarUrl, appearanceForPalette } from "@paperclipai/shared";
import { expect, it } from "vitest";
import { AgentAvatar, type AgentAvatarProps } from "./AgentAvatar";

it("offers both preset densities for immediate painting from the browser cache", () => {
  const appearance = appearanceForPalette("violet-ember");
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(<AgentAvatar appearance={appearance} size={24} />);
  const image = container.querySelector("img")!;

  expect(image.srcset).toBe(`${agentAvatarUrl(appearance, 24, 1)} 1x, ${agentAvatarUrl(appearance, 24, 2)} 2x`);
  expect(image.getAttribute("decoding")).toBe("sync");
});

it("requests sized 1x and 2x thumbnail URLs for custom avatar assets", () => {
  const custom = {
    ...appearanceForPalette("violet-ember"),
    customAvatarAssetId: "22222222-2222-4222-8222-222222222222",
  };
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(<AgentAvatar appearance={custom} size={24} />);
  const image = container.querySelector("img")!;

  expect(image.getAttribute("src")).toBe("/api/assets/22222222-2222-4222-8222-222222222222/content?size=32");
  expect(image.srcset).toBe(
    "/api/assets/22222222-2222-4222-8222-222222222222/content?size=32 1x, /api/assets/22222222-2222-4222-8222-222222222222/content?size=48 2x",
  );
  expect(image.getAttribute("decoding")).toBe("async");
});

it("eagerly loads repeat mounts only after the preset has loaded", () => {
  const appearance = appearanceForPalette("cherry-pop");
  const custom = { ...appearance, customAvatarAssetId: "22222222-2222-4222-8222-222222222222" };
  const container = document.createElement("div");
  const root = createRoot(container);
  let key = 0;
  function mount(props: AgentAvatarProps) {
    flushSync(() => root.render(<AgentAvatar key={++key} {...props} />));
    return container.querySelector("img")!;
  }

  try {
    const preset = { appearance, size: 32 } as const;
    const first = mount(preset);
    expect(first.getAttribute("loading")).toBe("lazy");
    first.dispatchEvent(new Event("load"));
    expect(mount(preset).getAttribute("loading")).toBe("eager");
    expect(mount({ appearance, size: 24 }).getAttribute("loading")).toBe("lazy");
    mount({ appearance: custom }).dispatchEvent(new Event("load"));
    expect(mount({ appearance: custom }).getAttribute("loading")).toBe("lazy");
  } finally {
    root.unmount();
  }
});
