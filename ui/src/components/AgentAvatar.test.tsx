// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { agentAvatarUrl, appearanceForPalette } from "@paperclipai/shared";
import { expect, it, vi } from "vitest";
import { AgentAvatar, type AgentAvatarProps } from "./AgentAvatar";

const settings = vi.hoisted(() => ({ uiRefresh: false }));
vi.mock("@/lib/ui-refresh", () => settings);

it("offers both preset densities for immediate painting from the browser cache", () => {
  const appearance = appearanceForPalette("violet-ember");
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(<AgentAvatar appearance={appearance} size={24} />);
  const image = container.querySelector("img")!;

  expect(image.srcset).toBe(`${agentAvatarUrl(appearance, 24, 1)} 1x, ${agentAvatarUrl(appearance, 24, 2)} 2x`);
  expect(image.getAttribute("decoding")).toBe("sync");
  expect(image.style.transform).toBe("");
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

it("uses shaded portraits even in small slots while retaining uploads, poses and explicit views", () => {
  const appearance = appearanceForPalette("lime-lagoon");
  const agent = { id: "agent", appearance };
  const custom = { ...appearance, customAvatarAssetId: "22222222-2222-4222-8222-222222222222" };
  const container = document.createElement("div");
  settings.uiRefresh = true;
  try {
    container.innerHTML = renderToStaticMarkup(<>
      <AgentAvatar agent={agent} size={16} label="Designer" />
      <AgentAvatar appearance={appearance} size={32} />
      <AgentAvatar appearance={custom} size={20} />
      <AgentAvatar agent={agent} pose="working" size={64} muted />
      <AgentAvatar agent={agent} view="front" size={24} />
    </>);
    const images = container.querySelectorAll("img");
    expect(images).toHaveLength(5);
    expect(Array.from(images, image => image.style.transform)).toEqual([
      "scaleX(-1)", "scaleX(-1)", "", "scaleX(-1)", "",
    ]);
    expect(images[0].closest('[role="img"]')?.getAttribute("aria-label")).toBe("Designer");
    expect(images[0].width).toBe(16);
    for (const image of [images[0], images[1]]) {
      expect(image.getAttribute("src")).toBe(agentAvatarUrl(appearance, 48, 1, "rest", false, "transparent", "portrait"));
      expect(image.srcset).toContain(agentAvatarUrl(appearance, 48, 2, "rest", false, "transparent", "portrait"));
    }
    expect(images[2].getAttribute("src")).toBe(agentAvatarUrl(custom, 20));
    expect(images[3].getAttribute("src")).toBe(agentAvatarUrl(appearance, 64, 1, "working", true, "transparent", "portrait"));
    expect(images[4].getAttribute("src")).toBe(agentAvatarUrl(appearance, 24));
  } finally {
    settings.uiRefresh = false;
  }
});

it("falls back from a failed upload to the palette character, then to initials", () => {
  const appearance = appearanceForPalette("deep-tide");
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const custom = { ...appearance, customAvatarAssetId: "33333333-3333-4333-8333-333333333333" };
    flushSync(() => root.render(<AgentAvatar appearance={custom} name="Codex Coder" />));
    expect(container.querySelector("img")!.getAttribute("src")).toBe(agentAvatarUrl(custom, 24, 1));
    flushSync(() => container.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(container.querySelector("img")!.getAttribute("src")).toBe(agentAvatarUrl(appearance, 24, 1));
    flushSync(() => container.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("CC");
  } finally {
    root.unmount();
  }
});
