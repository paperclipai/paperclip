import { describe, expect, it } from "vitest";
import {
  buildCopilotHeadlessEnv,
  buildCopilotRuntimeEnv,
  buildCopilotSkillsEnv,
  resolveCopilotBilling,
} from "./env.js";

describe("buildCopilotHeadlessEnv", () => {
  it("adds the quiet defaults without touching other variables", () => {
    expect(buildCopilotHeadlessEnv({ FOO: "bar" })).toEqual({
      FOO: "bar",
      NO_COLOR: "1",
      COPILOT_AUTO_UPDATE: "false",
    });
  });

  it("keeps values the operator set explicitly and replaces blank ones", () => {
    expect(buildCopilotHeadlessEnv({ NO_COLOR: "0", COPILOT_AUTO_UPDATE: "true" })).toMatchObject({
      NO_COLOR: "0",
      COPILOT_AUTO_UPDATE: "true",
    });
    expect(buildCopilotHeadlessEnv({ NO_COLOR: "  " }).NO_COLOR).toBe("1");
  });

  it("does not mutate its input", () => {
    const input = { FOO: "bar" };
    buildCopilotHeadlessEnv(input);
    expect(input).toEqual({ FOO: "bar" });
  });
});

describe("buildCopilotRuntimeEnv", () => {
  it("layers overrides over the host environment and always carries a PATH", () => {
    const runtime = buildCopilotRuntimeEnv({ PAPERCLIP_RUN_ID: "run-1" });
    expect(runtime.PAPERCLIP_RUN_ID).toBe("run-1");
    expect(runtime.NO_COLOR).toBe("1");
    expect(runtime.PATH ?? runtime.Path).toBeTruthy();
  });
});

describe("resolveCopilotBilling", () => {
  it("bills the GitHub plan by default", () => {
    expect(resolveCopilotBilling({})).toEqual({ billingType: "subscription", biller: "github" });
    expect(resolveCopilotBilling({ COPILOT_PROVIDER_BASE_URL: "  " }).billingType).toBe("subscription");
  });

  it("bills the model provider when a bring-your-own-key endpoint is configured", () => {
    expect(resolveCopilotBilling({ COPILOT_PROVIDER_BASE_URL: "https://llm.test/v1" })).toEqual({
      billingType: "api",
      biller: "openai",
    });
    expect(
      resolveCopilotBilling({ COPILOT_PROVIDER_BASE_URL: "https://x.test", COPILOT_PROVIDER_TYPE: " Anthropic " }).biller,
    ).toBe("anthropic");
  });
});

describe("buildCopilotSkillsEnv", () => {
  it("points Copilot at the per-run skills directory", () => {
    expect(buildCopilotSkillsEnv("/tmp/run/skills")).toEqual({
      env: { COPILOT_SKILLS_DIRS: "/tmp/run/skills" },
      warning: null,
    });
  });

  it("does nothing without a skills directory", () => {
    expect(buildCopilotSkillsEnv(null, "/mine")).toEqual({ env: {}, warning: null });
  });

  it("keeps skill directories the operator already listed", () => {
    expect(buildCopilotSkillsEnv("/tmp/run/skills", " /mine ").env.COPILOT_SKILLS_DIRS).toBe("/mine,/tmp/run/skills");
  });

  it("refuses a directory the comma-separated variable cannot carry", () => {
    const result = buildCopilotSkillsEnv("/work/a,b/skills");

    expect(result.env).toEqual({});
    expect(result.warning).toContain("contains a comma");
  });
});
