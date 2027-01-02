import { expect, it } from "vitest";
import { codexShellEnvironmentKeys, codexWindowsPlatformEnvironment } from "./codex-shell-environment.js";

it("forwards only missing Windows platform paths for local Codex shells", () => {
  const inherited = { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", HOMEDRIVE: "C:", HOMEPATH: "\\Users\\test", HOST_TOKEN: "secret" };
  const explicit = { SYSTEMROOT: "D:\\Windows" };
  const platform = codexWindowsPlatformEnvironment(explicit, inherited, "win32", false);
  expect(platform).toEqual({ WINDIR: "C:\\Windows", HOMEDRIVE: "C:", HOMEPATH: "\\Users\\test" });
  expect(codexShellEnvironmentKeys({ ...explicit, ...platform }, {}, false)).toEqual(expect.arrayContaining(["SYSTEMROOT", "WINDIR", "HOMEDRIVE", "HOMEPATH"]));
  expect(codexWindowsPlatformEnvironment({}, inherited, "win32", true)).toEqual({});
  expect(codexWindowsPlatformEnvironment({}, inherited, "linux", false)).toEqual({});
});

it("keeps the Windows sandbox profile path local and honors explicit overrides", () => {
  const host = { LOCALAPPDATA: "D:\\Users\\Renée\\AppData\\Local", APPDATA: "unrelated", SERVICE_SECRET: "private" };
  const local = codexWindowsPlatformEnvironment({}, host, "win32", false);
  expect(local).toEqual({ LOCALAPPDATA: host.LOCALAPPDATA });
  expect(codexShellEnvironmentKeys(local, {}, false)).toContain("LOCALAPPDATA");
  expect(codexWindowsPlatformEnvironment({ LocalAppData: "override" }, host, "win32", false)).toEqual({});
  expect(codexWindowsPlatformEnvironment({}, { LOCALAPPDATA: "  " }, "win32", false)).toEqual({});
  expect(codexWindowsPlatformEnvironment({}, host, "win32", true)).toEqual({});
  expect(codexWindowsPlatformEnvironment({}, host, "linux", false)).toEqual({});
});

it("keeps the Windows system drive separate from the user home drive for local Codex shells", () => {
  const host = { SystemDrive: "C:", HOMEDRIVE: "D:", ProgramData: "C:\\ProgramData" };
  const local = codexWindowsPlatformEnvironment({}, host, "win32", false);
  expect(local).toEqual({ SystemDrive: "C:", HOMEDRIVE: "D:" });
  expect(codexShellEnvironmentKeys(local, {}, false)).toContain("SystemDrive");
  expect(codexWindowsPlatformEnvironment({ SYSTEMDRIVE: "E:" }, host, "win32", false)).toEqual({ HOMEDRIVE: "D:" });
  expect(codexWindowsPlatformEnvironment({}, host, "win32", true)).toEqual({});
  expect(codexWindowsPlatformEnvironment({}, host, "linux", false)).toEqual({});
});

it("keeps a single usable Windows profile key without putting the profile value in shell policy", () => {
  const profile = "C:\\Users\\Renée Test\\AppData\\Local";
  const host = { LocalAppData: " ", localappdata: profile, LOCALAPPDATA: "D:\\other" };
  const inherited = codexWindowsPlatformEnvironment({}, host, "win32", false);
  expect(inherited).toEqual({ localappdata: profile });
  const policy = codexShellEnvironmentKeys(inherited, {}, false);
  expect(policy.filter((key) => key.toUpperCase() === "LOCALAPPDATA")).toEqual(["localappdata"]);
  expect(JSON.stringify(policy)).not.toContain("Renée Test");
  expect(codexWindowsPlatformEnvironment({ LOCALAPPDATA: "" }, host, "win32", false)).toEqual({});
});

it("admits assigned service secrets by name while retaining unassigned secret exclusions", () => {
  const assigned = { SLACK_BOT_TOKEN: "slack-canary", SERVICE_API_KEY: "key-canary", APP_SECRET: "secret-canary" };
  const names = codexShellEnvironmentKeys({ ...assigned, HOST_API_TOKEN: "host-canary" }, assigned, false);
  expect(names).toEqual(expect.arrayContaining(Object.keys(assigned)));
  expect(names).not.toContain("HOST_API_TOKEN");
  for (const value of Object.values(assigned)) expect(JSON.stringify(names)).not.toContain(value);
});

it("keeps Codex authentication, observability and runtime transports out of the service-secret opt-in", () => {
  const configured = {
    SLACK_BOT_TOKEN: "assigned", OPENAI_API_KEY: "openai", CODEX_API_KEY: "codex",
    PAPERCLIP_AI_PROVIDER_KEY: "managed", OTEL_EXPORTER_OTLP_HEADERS: "authorization=export",
    PAPERCLIP_NATIVE_MCP_TOKEN: "mcp",
  };
  const names = codexShellEnvironmentKeys(configured, configured, true);
  expect(names).toContain("SLACK_BOT_TOKEN");
  for (const key of Object.keys(configured).filter(key => key !== "SLACK_BOT_TOKEN")) expect(names).not.toContain(key);
});

it("does not turn a configured glob into permission to inherit other secrets", () => {
  const configured = { "*TOKEN*": "wildcard", "SERVICE[AB]_KEY": "pattern" };
  const names = codexShellEnvironmentKeys({ ...configured, HOST_TOKEN: "host" }, configured, true);
  expect(names).not.toContain("*TOKEN*");
  expect(names).not.toContain("SERVICE[AB]_KEY");
  expect(names).not.toContain("HOST_TOKEN");
});

it("removes the secret opt-in when a binding is removed or has not been resolved", () => {
  const environment = { SLACK_BOT_TOKEN: "old-provider-environment" };
  expect(codexShellEnvironmentKeys(environment, {}, false)).not.toContain("SLACK_BOT_TOKEN");
  expect(codexShellEnvironmentKeys(environment, { SLACK_BOT_TOKEN: { type: "secret_ref" } }, false)).not.toContain("SLACK_BOT_TOKEN");
  expect(codexShellEnvironmentKeys(environment, {}, true)).not.toContain("SLACK_BOT_TOKEN");
});

it("passes the run's GitHub broker capability so the gh and git launchers can fetch its credential", () => {
  const environment = { PAPERCLIP_GITHUB_BROKER_URL: "https://paperclip.example", PAPERCLIP_GITHUB_BROKER_TOKEN: "capability", PAPERCLIP_GITHUB_BRIDGE_TOKEN: "" };
  const names = codexShellEnvironmentKeys(environment, environment, true);
  expect(names).toEqual(expect.arrayContaining(["PAPERCLIP_GITHUB_BROKER_URL", "PAPERCLIP_GITHUB_BROKER_TOKEN"]));
  expect(names).not.toContain("PAPERCLIP_GITHUB_BRIDGE_TOKEN");
  expect(JSON.stringify(names)).not.toContain("capability");
});

it.each([false, true])("keeps certificate-trust names allowed before sandbox values exist (identity %s)", (identity) => {
  const names = codexShellEnvironmentKeys({}, {}, identity);
  expect(names).toEqual(expect.arrayContaining([
    "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "DENO_CERT", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  ]));
  expect(names).not.toContain("OPENAI_API_KEY");
});
