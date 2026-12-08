import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCopilotEnvAuth, detectLocalCopilotAuth } from "./auth.js";

describe("detectCopilotEnvAuth", () => {
  it("names the variable that carries a GitHub token, in Copilot's precedence order", () => {
    expect(detectCopilotEnvAuth({ GITHUB_TOKEN: "t", GH_TOKEN: "t" })).toBe("GH_TOKEN environment variable");
    expect(detectCopilotEnvAuth({ COPILOT_GITHUB_TOKEN: "t", GH_TOKEN: "t" })).toBe(
      "COPILOT_GITHUB_TOKEN environment variable",
    );
  });

  it("accepts a bring-your-own-key provider and ignores blank values", () => {
    expect(detectCopilotEnvAuth({ COPILOT_PROVIDER_BASE_URL: "https://llm.test/v1" })).toContain("bring-your-own-key");
    expect(detectCopilotEnvAuth({ GH_TOKEN: "  ", COPILOT_PROVIDER_BASE_URL: "" })).toBeNull();
  });

  it("never echoes the secret", () => {
    expect(detectCopilotEnvAuth({ GH_TOKEN: "dummy-token-value" })).not.toContain("dummy-token-value");
  });
});

describe("detectLocalCopilotAuth", () => {
  let copilotHome: string;

  const writeConfig = (contents: string) => fs.writeFile(path.join(copilotHome, "config.json"), contents);

  beforeEach(async () => {
    copilotHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-copilot-auth-"));
    for (const key of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_PROVIDER_BASE_URL"]) {
      vi.stubEnv(key, "");
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(copilotHome, { recursive: true, force: true });
  });

  it("finds the login Copilot records in config.json, tolerating its // comment lines", async () => {
    await writeConfig(
      [
        "// User settings belong in settings.json.",
        "// This file is managed automatically.",
        JSON.stringify({ loggedInUsers: [{ host: "https://github.com", login: "octocat" }] }),
      ].join("\n"),
    );

    await expect(detectLocalCopilotAuth({ COPILOT_HOME: copilotHome })).resolves.toBe(
      `${path.join(copilotHome, "config.json")} (copilot login)`,
    );
  });

  it("falls back to lastLoggedInUser", async () => {
    await writeConfig(JSON.stringify({ lastLoggedInUser: { host: "https://github.com", login: "octocat" } }));

    await expect(detectLocalCopilotAuth({ COPILOT_HOME: copilotHome })).resolves.toContain("copilot login");
  });

  it("looks where the CLI will, when the adapter overrides HOME instead of COPILOT_HOME", async () => {
    vi.stubEnv("COPILOT_HOME", "");
    const configDir = path.join(copilotHome, ".copilot");
    await fs.mkdir(configDir);
    await fs.writeFile(path.join(configDir, "config.json"), JSON.stringify({ loggedInUsers: [{ login: "octocat" }] }));

    await expect(detectLocalCopilotAuth({ HOME: copilotHome })).resolves.toBe(
      `${path.join(configDir, "config.json")} (copilot login)`,
    );
  });

  it("reports nothing when signed out, unreadable or absent", async () => {
    await writeConfig(JSON.stringify({ loggedInUsers: [], trustedFolders: ["/x"] }));
    await expect(detectLocalCopilotAuth({ COPILOT_HOME: copilotHome })).resolves.toBeNull();

    await writeConfig("{ not json");
    await expect(detectLocalCopilotAuth({ COPILOT_HOME: copilotHome })).resolves.toBeNull();

    await fs.rm(path.join(copilotHome, "config.json"));
    await expect(detectLocalCopilotAuth({ COPILOT_HOME: copilotHome })).resolves.toBeNull();
  });

  it("prefers a token from the adapter env or the host env over the stored login", async () => {
    await writeConfig(JSON.stringify({ loggedInUsers: [{ login: "octocat" }] }));

    await expect(detectLocalCopilotAuth({ COPILOT_HOME: copilotHome, GH_TOKEN: "t" })).resolves.toBe(
      "GH_TOKEN environment variable",
    );

    vi.stubEnv("GITHUB_TOKEN", "from-host");
    await expect(detectLocalCopilotAuth({ COPILOT_HOME: copilotHome })).resolves.toBe(
      "GITHUB_TOKEN environment variable",
    );
  });
});
