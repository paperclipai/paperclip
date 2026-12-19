import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { antigravityPrivateEnvironment } from "./antigravity-process.js";

const OWNED_KEYS = [
  "AGY_ACP_FORCE_FILE_STORAGE", "AGY_CLI_DISABLE_AUTO_UPDATE", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "BROWSER",
  "GEMINI_HOME", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
];
const homes: string[] = [];

async function privateHome(): Promise<string> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-env-")));
  homes.push(home);
  return home;
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

describe("antigravityPrivateEnvironment", () => {
  it("keeps the host's proxy and certificate trust settings", async () => {
    const transport = {
      HTTP_PROXY: "http://proxy.example.test:3128",
      HTTPS_PROXY: "http://proxy.example.test:3128",
      NO_PROXY: "127.0.0.1,localhost",
      ALL_PROXY: "socks5://proxy.example.test:1080",
      http_proxy: "http://http.example.test:8080",
      https_proxy: "http://https.example.test:8080",
      no_proxy: "localhost",
      all_proxy: "socks5://fallback.example.test:1080",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      SSL_CERT_DIR: "/etc/ssl/certs",
      GIT_SSL_CAINFO: "/etc/ssl/certs/git.pem",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/extra.pem",
      DENO_CERT: "/etc/ssl/certs/deno.pem",
      REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
      CURL_CA_BUNDLE: "/etc/ssl/certs/curl.pem",
    };
    const environment = await antigravityPrivateEnvironment(await privateHome(), transport);
    expect(environment).toMatchObject(transport);
    expect(Object.keys(environment).sort()).toEqual([...OWNED_KEYS, ...Object.keys(transport)].sort());
  });

  it("ignores host provider credentials, API endpoints, hooks and private path overrides", async () => {
    const home = await privateHome();
    const environment = await antigravityPrivateEnvironment(home, {
      HTTPS_PROXY: "http://proxy.example.test:3128",
      GEMINI_API_KEY: "host-key",
      GOOGLE_API_KEY: "host-key",
      GOOGLE_APPLICATION_CREDENTIALS: "/host/adc.json",
      GOOGLE_CLOUD_PROJECT: "host-project",
      CLOUDSDK_CONFIG: "/host/gcloud",
      ANTIGRAVITY_API_ENDPOINT: "https://host.example.test",
      NODE_OPTIONS: "--require /host/hook.js",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      PAPERCLIP_API_KEY: "host-key",
      PYTHONPATH: "/host/python",
      LD_PRELOAD: "/host/hook.so",
      HOME: "/host/home",
      PATH: "/host/bin",
      TMPDIR: "/host/tmp",
      XDG_CONFIG_HOME: "/host/config",
      GEMINI_HOME: "/host/gemini",
      AGY_CLI_DISABLE_AUTO_UPDATE: "0",
    });
    expect(Object.keys(environment).sort()).toEqual([...OWNED_KEYS, "HTTPS_PROXY"].sort());
    expect(environment).toMatchObject({
      PATH: "/usr/bin:/bin",
      HOME: join(home, "host-home"),
      GEMINI_HOME: home,
      TMPDIR: join(home, "tmp"),
      XDG_CONFIG_HOME: join(home, "config"),
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    });
  });

  it("omits missing, empty and invalid transport values", async () => {
    expect(Object.keys(await antigravityPrivateEnvironment(await privateHome(), {})).sort()).toEqual(OWNED_KEYS);
    const environment = await antigravityPrivateEnvironment(await privateHome(), {
      HTTPS_PROXY: "", NO_PROXY: "", SSL_CERT_FILE: "/etc/ssl/\0invalid",
    });
    expect(Object.keys(environment).sort()).toEqual(OWNED_KEYS);
  });
});
