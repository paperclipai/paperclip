import { describe, expect, it } from "vitest";
import { namedGatewayContextToolDefinitions } from "../routes/tool-gateway.js";

describe("named gateway context tools", () => {
  it("offers every resource and prompt tool to an unrestricted token", () => {
    expect(namedGatewayContextToolDefinitions(null).map((tool) => tool.name)).toEqual([
      "paperclip_list_resources", "paperclip_read_resource", "paperclip_list_prompts", "paperclip_get_prompt",
    ]);
  });

  it("hides context tools a tools-only token would be denied (gateway_token_action_denied)", () => {
    expect(namedGatewayContextToolDefinitions(["tools/list", "tools/call"])).toEqual([]);
  });

  it("offers only the context actions the token allows", () => {
    expect(namedGatewayContextToolDefinitions(["tools/list", "tools/call", "resources/list", "resources/read"]).map((tool) => tool.name))
      .toEqual(["paperclip_list_resources", "paperclip_read_resource"]);
  });
});
