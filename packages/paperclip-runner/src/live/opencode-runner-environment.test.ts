import { afterEach, expect, it, vi } from "vitest";
import { configuredEnvironmentProjection } from "../configured-environment.js";
import { OPENROUTER_IGNORED_HOSTS_ENV } from "../drivers/opencode/provider-proxy.js";
import { createSanitizedOpenCodeRunnerEnvironment } from "./runnerd-codex-transport.js";

afterEach(() => { vi.unstubAllEnvs(); });

const NETWORK_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];

it.each([true, false])("uses the controller's proxy and certificate settings only when allowed (allowed %s)", (allowed) => {
  for (const key of NETWORK_KEYS) vi.stubEnv(key, "controller-value");
  vi.stubEnv("LANG", "en_US.UTF-8");
  vi.stubEnv("TZ", "UTC");
  const inherited = createSanitizedOpenCodeRunnerEnvironment({ PATH: "/bin" }, allowed);
  for (const key of NETWORK_KEYS) expect(inherited[key], key).toBe(allowed ? "controller-value" : undefined);
  expect(inherited).toMatchObject({ PATH: "/bin", LANG: "en_US.UTF-8", TZ: "UTC" });
  const own = createSanitizedOpenCodeRunnerEnvironment({ HTTPS_PROXY: "run-value", SSL_CERT_FILE: "/run/ca.pem" }, allowed);
  expect(own).toMatchObject({ HTTPS_PROXY: "run-value", SSL_CERT_FILE: "/run/ca.pem" });
});

it("keeps the controller's settings by default", () => {
  vi.stubEnv("HTTPS_PROXY", "controller-value");
  expect(createSanitizedOpenCodeRunnerEnvironment({}).HTTPS_PROXY).toBe("controller-value");
});

it("passes the operator's ignored OpenRouter hosts to the runner without showing them to the agent", () => {
  vi.stubEnv(OPENROUTER_IGNORED_HOSTS_ENV, undefined);
  expect(createSanitizedOpenCodeRunnerEnvironment({})).not.toHaveProperty(OPENROUTER_IGNORED_HOSTS_ENV);
  vi.stubEnv(OPENROUTER_IGNORED_HOSTS_ENV, "open-inference");
  expect(createSanitizedOpenCodeRunnerEnvironment({})[OPENROUTER_IGNORED_HOSTS_ENV]).toBe("open-inference");
  expect(configuredEnvironmentProjection({ [OPENROUTER_IGNORED_HOSTS_ENV]: "open-inference" })).not.toHaveProperty(OPENROUTER_IGNORED_HOSTS_ENV);
});
