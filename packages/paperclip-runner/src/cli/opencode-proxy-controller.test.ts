import { expect, it, vi } from "vitest";
import { createOpenCodeProxyControllerRequests } from "./opencode-proxy-controller.js";
import { OpenCodeFailedToolResult, OpenCodeStoppedToolResult } from "../drivers/opencode/stopped-tool-result.js";

it("keeps the controller's stop outcome alongside the original content item", async () => {
  const controller = createOpenCodeProxyControllerRequests(vi.fn());
  const pending = controller.request("item/tool/call", {});
  const content = { text: "Paperclip stopped the active provider turn", type: "inputText" };
  controller.respond({
    id: "opencode-1", result: { success: false, outcome: "cancelled", contentItems: [content] },
  });
  await expect(pending).resolves.toBeInstanceOf(OpenCodeStoppedToolResult);
  expect(await pending).toMatchObject({ content });

  const ordinary = controller.request("item/tool/call", {});
  controller.respond({ id: "opencode-2", result: { success: false, contentItems: [content] } });
  await expect(ordinary).resolves.toBeInstanceOf(OpenCodeFailedToolResult);
  expect(await ordinary).toMatchObject({ content });
});
