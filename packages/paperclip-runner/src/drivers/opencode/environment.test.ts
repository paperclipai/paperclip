import { describe, expect, it } from "vitest";
import { CONFIGURED_ENVIRONMENT_KEYS, configuredEnvironmentProjection } from "../../configured-environment.js";
import { configuredOpenCodeEnvironment } from "./environment.js";

describe("configuredOpenCodeEnvironment", () => {
  it("strips blank provider base URLs that trigger fetch() URL errors while keeping valid URLs", () => {
    const projected = configuredEnvironmentProjection({
      OPENAI_BASE_URL: "",
      ANTHROPIC_BASE_URL: "   ",
      PAPERCLIP_AI_PROVIDER_URL: "",
      XAI_BASE_URL: "https://api.x.ai/v1",
      CUSTOM_OK: "value",
    });

    const env = configuredOpenCodeEnvironment(projected);

    expect("OPENAI_BASE_URL" in env).toBe(false);
    expect("ANTHROPIC_BASE_URL" in env).toBe(false);
    expect("PAPERCLIP_AI_PROVIDER_URL" in env).toBe(false);
    expect(env.XAI_BASE_URL).toBe("https://api.x.ai/v1");
    expect(env.CUSTOM_OK).toBe("value");
    expect(JSON.parse(env[CONFIGURED_ENVIRONMENT_KEYS]!)).toEqual(["CUSTOM_OK", "XAI_BASE_URL"]);
  });
});
