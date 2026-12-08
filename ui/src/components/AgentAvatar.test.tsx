// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { agentAvatarUrl, appearanceForPalette } from "@paperclipai/shared";
import { expect, it } from "vitest";
import { AgentAvatar } from "./AgentAvatar";

it("offers both preset densities for immediate painting from the browser cache", () => {
  const appearance = appearanceForPalette("violet-ember");
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(<AgentAvatar appearance={appearance} size={24} />);
  const image = container.querySelector("img")!;

  expect(image.srcset).toBe(`${agentAvatarUrl(appearance, 24, 1)} 1x, ${agentAvatarUrl(appearance, 24, 2)} 2x`);
  expect(image.getAttribute("decoding")).toBe("sync");
});
