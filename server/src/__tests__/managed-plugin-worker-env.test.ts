import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  isManagedAutoInstalledPlugin,
  isManagedPluginEnabledForCompany,
  managedPluginEnabledCompanies,
  managedPluginWorkerEnvGrant,
} from "../services/managed-plugin-worker-env.js";

describe("managed plugin grants", () => {
  const pluginKey = "paperclip.daytona-sandbox-provider";
  const companyId = "f0679247-e2be-5a76-adb6-6bd360e5a833";
  let root: string;
  const env = (plugins: Record<string, unknown>) => ({
    [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
    [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({ v: 1, mode: "cloud", catalogVersion: "1", features: {}, plugins }),
  });
  async function distributionPlugin(key: string, id: string) {
    const directory = path.join(root, "distribution", key);
    await mkdir(path.join(directory, "dist"), { recursive: true });
    await writeFile(path.join(directory, "package.json"), JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }));
    await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(directory, "dist/worker.js"), "export {};");
    await writeFile(path.join(root, "distribution/catalog.json"), JSON.stringify({ schemaVersion: 1, plugins: [{
      key, pluginKey: id, version: "1.0.0", directory: key, digest: distributionBundleDigest(directory),
    }] }));
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "managed-worker-env-"));
    await mkdir(path.join(root, "sandbox-providers/daytona"), { recursive: true });
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("reads each section separately", () => {
    const granted = env({ autoInstall: ["daytona"], workerEnv: { daytona: ["PROVIDER_ORIGIN"] } });
    expect(managedPluginWorkerEnvGrant(pluginKey, granted)).toEqual(["PROVIDER_ORIGIN"]);
    expect(managedPluginEnabledCompanies(pluginKey, granted)).toEqual([]);
    const enabled = env({ autoInstall: ["daytona"], enabledCompanies: { daytona: [companyId] } });
    expect(managedPluginEnabledCompanies(pluginKey, enabled)).toEqual([companyId]);
    expect(managedPluginWorkerEnvGrant(pluginKey, enabled)).toEqual([]);
  });

  it("gives nothing on a self-hosted instance or to another plugin", () => {
    expect(managedPluginWorkerEnvGrant(pluginKey, { [BUNDLED_CATALOG_ROOT_ENV_VAR]: root })).toEqual([]);
    const granted = env({ autoInstall: ["daytona"], workerEnv: { daytona: ["PROVIDER_ORIGIN"] }, enabledCompanies: { daytona: [companyId] } });
    expect(managedPluginWorkerEnvGrant("example.other", granted)).toEqual([]);
    expect(managedPluginEnabledCompanies("example.other", granted)).toEqual([]);
  });

  it("gives variables to a digest-verified distribution plugin", async () => {
    await distributionPlugin("example-extension", "example.extension");
    const granted = env({ autoInstall: ["example-extension"], workerEnv: { "example-extension": ["PROVIDER_ORIGIN"] } });
    expect(managedPluginWorkerEnvGrant("example.extension", granted)).toEqual(["PROVIDER_ORIGIN"]);
  });

  it("does not read inherited properties for a catalog key named after one", async () => {
    await distributionPlugin("constructor", "example.extension");
    const granted = env({ autoInstall: ["constructor"], workerEnv: { constructor: ["PROVIDER_ORIGIN"] }, enabledCompanies: {} });
    expect(managedPluginWorkerEnvGrant("example.extension", granted)).toEqual(["PROVIDER_ORIGIN"]);
    expect(managedPluginEnabledCompanies("example.extension", granted)).toEqual([]);
    const enabled = env({ autoInstall: ["constructor"], workerEnv: {}, enabledCompanies: { constructor: [companyId] } });
    expect(managedPluginEnabledCompanies("example.extension", enabled)).toEqual([companyId]);
    expect(managedPluginWorkerEnvGrant("example.extension", enabled)).toEqual([]);
  });

  it("identifies operator-managed autoInstall plugins and enabledCompanies scopes", async () => {
    await distributionPlugin("example-broker", "example.broker");
    const globalManaged = env({ autoInstall: ["example-broker"] });
    expect(isManagedAutoInstalledPlugin("example.broker", globalManaged)).toBe(true);
    expect(hasManagedPluginEnabledCompaniesScope("example.broker", globalManaged)).toBe(false);
    expect(isManagedAutoInstalledPlugin("example.other", globalManaged)).toBe(false);
    expect(isManagedAutoInstalledPlugin("example.broker", { [BUNDLED_CATALOG_ROOT_ENV_VAR]: root })).toBe(false);

    const scopedManaged = env({ autoInstall: ["example-broker"], enabledCompanies: { "example-broker": [companyId] } });
    expect(isManagedAutoInstalledPlugin("example.broker", scopedManaged)).toBe(true);
    expect(hasManagedPluginEnabledCompaniesScope("example.broker", scopedManaged)).toBe(true);
    expect(managedPluginEnabledCompanies("example.broker", scopedManaged)).toEqual([companyId]);
  });

  it("identifies auto-installed managed plugins and scopes company authorization to enabledCompanies when narrowed", async () => {
    const otherCompanyId = "11111111-2222-4333-8444-555555555555";
    await distributionPlugin("paperclip-ai", "paperclip-cloud.plugin-paperclip-ai");

    const instanceWide = env({ autoInstall: ["paperclip-ai"] });
    expect(isManagedAutoInstalledPlugin("paperclip-cloud.plugin-paperclip-ai", instanceWide)).toBe(true);
    expect(isManagedAutoInstalledPlugin("thirdparty.untrusted", instanceWide)).toBe(false);
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-paperclip-ai", companyId, instanceWide)).toBe(true);
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-paperclip-ai", otherCompanyId, instanceWide)).toBe(true);
    expect(isManagedPluginEnabledForCompany("thirdparty.untrusted", companyId, instanceWide)).toBe(false);

    const narrowed = env({
      autoInstall: ["paperclip-ai"],
      enabledCompanies: { "paperclip-ai": [companyId] },
    });
    expect(isManagedAutoInstalledPlugin("paperclip-cloud.plugin-paperclip-ai", narrowed)).toBe(true);
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-paperclip-ai", companyId, narrowed)).toBe(true);
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-paperclip-ai", otherCompanyId, narrowed)).toBe(false);

    expect(isManagedAutoInstalledPlugin("paperclip-cloud.plugin-paperclip-ai", { [BUNDLED_CATALOG_ROOT_ENV_VAR]: root })).toBe(false);
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-paperclip-ai", companyId, { [BUNDLED_CATALOG_ROOT_ENV_VAR]: root })).toBe(false);
  });

  it("allows autoInstall plugins without enabledCompanies and restricts when enabledCompanies is set", async () => {
    const otherCompanyId = "11111111-1111-4111-8111-111111111111";
    await distributionPlugin("account", "paperclip-cloud.plugin-account");

    // Self-hosted: always false.
    expect(
      isManagedPluginEnabledForCompany("paperclip-cloud.plugin-account", companyId, {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      }),
    ).toBe(false);

    // autoInstall without enabledCompanies: enabled for any company, third-party excluded.
    const autoInstallOnly = env({ autoInstall: ["account"] });
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-account", companyId, autoInstallOnly)).toBe(true);
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-account", otherCompanyId, autoInstallOnly)).toBe(true);
    expect(isManagedPluginEnabledForCompany("example.third-party", companyId, autoInstallOnly)).toBe(false);

    // Narrower enabledCompanies on another plugin does not restrict account; restricts daytona.
    const restrictedOther = env({
      autoInstall: ["account", "daytona"],
      enabledCompanies: { daytona: [companyId] },
    });
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-account", otherCompanyId, restrictedOther)).toBe(true);
    expect(isManagedPluginEnabledForCompany(pluginKey, companyId, restrictedOther)).toBe(true);
    expect(isManagedPluginEnabledForCompany(pluginKey, otherCompanyId, restrictedOther)).toBe(false);

    // Narrower enabledCompanies on account itself restricts it to listed companies.
    const restrictedAccount = env({
      autoInstall: ["account"],
      enabledCompanies: { account: [companyId] },
    });
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-account", companyId, restrictedAccount)).toBe(true);
    expect(isManagedPluginEnabledForCompany("paperclip-cloud.plugin-account", otherCompanyId, restrictedAccount)).toBe(false);
  });
});
