import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCopilotHome } from "./home.js";

describe("resolveCopilotHome", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers the COPILOT_HOME the CLI will run with", () => {
    vi.stubEnv("COPILOT_HOME", "/srv/copilot");

    expect(resolveCopilotHome({ COPILOT_HOME: "/agent/copilot", HOME: "/agent" })).toBe("/agent/copilot");
  });

  it("falls back to the server's COPILOT_HOME", () => {
    vi.stubEnv("COPILOT_HOME", "/srv/copilot");

    expect(resolveCopilotHome({})).toBe("/srv/copilot");
  });

  it("looks under a HOME override, because that is the home the CLI sees", () => {
    vi.stubEnv("COPILOT_HOME", "");

    expect(resolveCopilotHome({ HOME: "/home/agent" })).toBe(path.join("/home/agent", ".copilot"));
  });

  it("defaults to .copilot in the server user's home", () => {
    vi.stubEnv("COPILOT_HOME", "");

    expect(resolveCopilotHome()).toBe(path.join(os.homedir(), ".copilot"));
  });

  it("ignores blank values and secret bindings", () => {
    vi.stubEnv("COPILOT_HOME", "");

    expect(resolveCopilotHome({ COPILOT_HOME: "  ", HOME: { type: "secret_ref", secretId: "s1" } })).toBe(
      path.join(os.homedir(), ".copilot"),
    );
  });

  it("makes a relative COPILOT_HOME absolute", () => {
    expect(resolveCopilotHome({ COPILOT_HOME: "state/copilot" })).toBe(path.resolve("state/copilot"));
  });
});
