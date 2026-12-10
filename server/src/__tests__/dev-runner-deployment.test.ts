import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeConfiguredDevMode,
  formatIgnoredDeploymentEnvWarning,
  ignoredDeploymentEnvKeys,
  readConfiguredDevDeployment,
  resolveDevRunnerConfigPath,
} from "../../../scripts/dev-runner-deployment.ts";

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-dev-runner-deployment-"));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(configPath: string, server: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ server }));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("resolveDevRunnerConfigPath", () => {
  it("prefers PAPERCLIP_CONFIG", () => {
    const root = makeTempDir();
    expect(resolveDevRunnerConfigPath({ PAPERCLIP_CONFIG: "./custom.json" }, root)).toBe(
      path.resolve("./custom.json"),
    );
  });

  it("finds a repo-local config above the working directory", () => {
    const root = makeTempDir();
    const configPath = path.join(root, ".paperclip", "config.json");
    writeConfig(configPath, {});
    const cwd = path.join(root, "server");
    fs.mkdirSync(cwd);
    expect(resolveDevRunnerConfigPath({}, cwd)).toBe(configPath);
  });

  it("falls back to the instance config under PAPERCLIP_HOME", () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    expect(
      resolveDevRunnerConfigPath({ PAPERCLIP_HOME: home, PAPERCLIP_INSTANCE_ID: "dev" }, root),
    ).toBe(path.join(home, "instances", "dev", "config.json"));
  });
});

describe("describeConfiguredDevMode", () => {
  it("reports local_trusted when the config is missing", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      "local_trusted (default)",
    );
  });

  it("reports local_trusted when the config does not choose authenticated mode", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeConfig(configPath, { deploymentMode: "local_trusted" });
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      "local_trusted (default)",
    );
  });

  it("reports the authenticated mode and exposure that the config sets", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeConfig(configPath, { deploymentMode: "authenticated", exposure: "public" });
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      `authenticated/public (from ${configPath})`,
    );
  });

  it("uses private exposure when the config leaves it out", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeConfig(configPath, { deploymentMode: "authenticated" });
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      `authenticated/private (from ${configPath})`,
    );
  });

  it("uses the caller's local_trusted label", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    expect(
      describeConfiguredDevMode(readConfiguredDevDeployment(configPath), "local_trusted (bind=loopback)"),
    ).toBe("local_trusted (bind=loopback)");
  });

  it("treats an unreadable config as local_trusted", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    fs.writeFileSync(configPath, "{not json");
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      "local_trusted (default)",
    );
  });
});

describe("ignoredDeploymentEnvKeys", () => {
  it("lists deployment variables that the runner removed", () => {
    expect(
      ignoredDeploymentEnvKeys(
        { PAPERCLIP_DEPLOYMENT_MODE: "authenticated", PAPERCLIP_DEPLOYMENT_EXPOSURE: "private" },
        {},
      ),
    ).toEqual(["PAPERCLIP_DEPLOYMENT_MODE", "PAPERCLIP_DEPLOYMENT_EXPOSURE"]);
  });

  it("lists deployment variables that the runner replaced", () => {
    expect(
      ignoredDeploymentEnvKeys(
        { PAPERCLIP_DEPLOYMENT_MODE: "authenticated", PAPERCLIP_DEPLOYMENT_EXPOSURE: "public" },
        { PAPERCLIP_DEPLOYMENT_MODE: "authenticated", PAPERCLIP_DEPLOYMENT_EXPOSURE: "private" },
      ),
    ).toEqual(["PAPERCLIP_DEPLOYMENT_EXPOSURE"]);
  });

  it("ignores unset and empty variables", () => {
    expect(ignoredDeploymentEnvKeys({ PAPERCLIP_DEPLOYMENT_MODE: " " }, {})).toEqual([]);
    expect(ignoredDeploymentEnvKeys({}, { PAPERCLIP_DEPLOYMENT_MODE: "authenticated" })).toEqual([]);
  });
});

describe("formatIgnoredDeploymentEnvWarning", () => {
  it("returns nothing when no variable was ignored", () => {
    expect(formatIgnoredDeploymentEnvWarning([], "/tmp/config.json")).toBeNull();
  });

  it("names the ignored variables and the supported alternatives", () => {
    expect(
      formatIgnoredDeploymentEnvWarning(["PAPERCLIP_DEPLOYMENT_MODE"], "/tmp/config.json"),
    ).toBe(
      "[paperclip] warning: the dev runner ignores PAPERCLIP_DEPLOYMENT_MODE. " +
        "It sets the mode from --bind, or from server.deploymentMode and server.exposure in /tmp/config.json.",
    );
  });
});
