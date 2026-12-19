import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeConfiguredDevMode,
  formatIgnoredDeploymentEnvWarning,
  ignoredDeploymentEnvKeys,
  pickDeploymentEnv,
  readConfiguredDevDeployment,
  resolveServerCwdEnvPath,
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

function writeEnvFile(configPath: string, contents: string) {
  const envPath = path.join(path.dirname(configPath), ".env");
  fs.writeFileSync(envPath, contents);
  return envPath;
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

  it("lets the config's .env file override the config mode", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeConfig(configPath, { deploymentMode: "authenticated", exposure: "private" });
    const envPath = writeEnvFile(configPath, "# local\nPAPERCLIP_DEPLOYMENT_MODE=local_trusted\n");
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      `local_trusted (from ${envPath})`,
    );
  });

  it("reads authenticated mode and exposure from the config's .env file", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeConfig(configPath, { deploymentMode: "local_trusted" });
    const envPath = writeEnvFile(
      configPath,
      "export PAPERCLIP_DEPLOYMENT_MODE=\"authenticated\"\nPAPERCLIP_DEPLOYMENT_EXPOSURE='public' # shared\n",
    );
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      `authenticated/public (from ${envPath})`,
    );
  });

  it("names both files when the mode and exposure come from different places", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeConfig(configPath, { deploymentMode: "authenticated", exposure: "private" });
    const envPath = writeEnvFile(configPath, "PAPERCLIP_DEPLOYMENT_EXPOSURE=public\n");
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      `authenticated/public (from ${configPath} and ${envPath})`,
    );
  });

  it("parses the config's .env file the way the server does", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeConfig(configPath, { deploymentMode: "authenticated", exposure: "private" });
    const envPath = writeEnvFile(configPath, "PAPERCLIP_DEPLOYMENT_EXPOSURE=public#comment\n");
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      `authenticated/public (from ${configPath} and ${envPath})`,
    );
  });

  it("reads the server's working-directory .env file after the config's .env file", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "instance", "config.json");
    writeConfig(configPath, { deploymentMode: "authenticated", exposure: "private" });
    const cwdEnvPath = path.join(dir, "server.env");
    fs.writeFileSync(cwdEnvPath, "PAPERCLIP_DEPLOYMENT_EXPOSURE=public\nPAPERCLIP_DEPLOYMENT_MODE=local_trusted\n");
    const envPath = writeEnvFile(configPath, "PAPERCLIP_DEPLOYMENT_MODE=authenticated\n");
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath, cwdEnvPath))).toBe(
      `authenticated/public (from ${envPath} and ${cwdEnvPath})`,
    );
  });

  it("names the working-directory .env file when it sets local_trusted", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "config.json");
    writeConfig(configPath, { deploymentMode: "authenticated" });
    const cwdEnvPath = path.join(dir, "server.env");
    fs.writeFileSync(cwdEnvPath, "PAPERCLIP_DEPLOYMENT_MODE=local_trusted\n");
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath, cwdEnvPath))).toBe(
      `local_trusted (from ${cwdEnvPath})`,
    );
  });

  it("ignores invalid values in the config's .env file", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeConfig(configPath, { deploymentMode: "authenticated" });
    writeEnvFile(configPath, "PAPERCLIP_DEPLOYMENT_MODE=bogus\n");
    expect(describeConfiguredDevMode(readConfiguredDevDeployment(configPath))).toBe(
      `authenticated/private (from ${configPath})`,
    );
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

  it("does not list a removed variable that the server reloads from the config's .env file", () => {
    const configPath = path.join(makeTempDir(), "config.json");
    writeEnvFile(configPath, "PAPERCLIP_DEPLOYMENT_MODE=authenticated\n");
    const deployment = readConfiguredDevDeployment(configPath);
    expect(ignoredDeploymentEnvKeys({ PAPERCLIP_DEPLOYMENT_MODE: "authenticated" }, {}, deployment)).toEqual([]);
    expect(ignoredDeploymentEnvKeys({ PAPERCLIP_DEPLOYMENT_MODE: "local_trusted" }, {}, deployment)).toEqual([
      "PAPERCLIP_DEPLOYMENT_MODE",
    ]);
    expect(
      ignoredDeploymentEnvKeys(
        { PAPERCLIP_DEPLOYMENT_MODE: "authenticated" },
        { PAPERCLIP_DEPLOYMENT_MODE: "local_trusted" },
        deployment,
      ),
    ).toEqual(["PAPERCLIP_DEPLOYMENT_MODE"]);
  });

  it("ignores unset and empty variables", () => {
    expect(ignoredDeploymentEnvKeys({ PAPERCLIP_DEPLOYMENT_MODE: " " }, {})).toEqual([]);
    expect(ignoredDeploymentEnvKeys({}, { PAPERCLIP_DEPLOYMENT_MODE: "authenticated" })).toEqual([]);
  });
});

describe("resolveServerCwdEnvPath", () => {
  it("points at the server package's .env file", () => {
    expect(resolveServerCwdEnvPath({}, "/repo")).toBe(path.join("/repo", "server", ".env"));
  });

  it("returns null when PAPERCLIP_DISABLE_CWD_ENV_FILE is true", () => {
    expect(resolveServerCwdEnvPath({ PAPERCLIP_DISABLE_CWD_ENV_FILE: "true" }, "/repo")).toBeNull();
  });
});

describe("pickDeploymentEnv", () => {
  it("copies only the deployment variables", () => {
    expect(
      pickDeploymentEnv({
        PAPERCLIP_DEPLOYMENT_MODE: "authenticated",
        PAPERCLIP_HOME: "/tmp/home",
      }),
    ).toEqual({ PAPERCLIP_DEPLOYMENT_MODE: "authenticated" });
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
        "It sets the mode from --bind, or from server.deploymentMode and server.exposure in /tmp/config.json and the .env files the server loads.",
    );
  });
});
