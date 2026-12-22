import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { prepareCodexRuntimeConfig } from "../../../packages/adapters/codex-local/src/server/runtime-config.js";
import { prepareOpenCodeRuntimeConfig } from "../../../packages/adapters/opencode-local/src/server/runtime-config.js";
import { preparePiRuntimeConfig } from "../../../packages/adapters/pi-local/src/server/runtime-config.js";

const SERVER_VALUE = "made-up-server-value";
const RUN_VALUE = "made-up-run-value";
let root: string;
let restore: () => void;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "provider-setting-"));
  restore = () => {};
  vi.stubEnv("EXAMPLE_SERVER_ONLY", SERVER_VALUE);
});
afterEach(async () => {
  restore();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

const headers = { "X-Server": "{env:EXAMPLE_SERVER_ONLY}", "X-Run": "{env:EXAMPLE_RUN_ONLY}", "X-None": "{env:EXAMPLE_MISSING}" };
const ADAPTERS = {
  opencode: {
    key: "PAPERCLIP_OPENCODE_PROVIDERS", text: { example: { options: { headers } } },
    write: async (env: Record<string, string>) => {
      const prepared = await prepareOpenCodeRuntimeConfig({ env: { ...env, XDG_CONFIG_HOME: root }, config: {} });
      const text = await fs.readFile(path.join(prepared.env.XDG_CONFIG_HOME!, "opencode", "opencode.json"), "utf8");
      await prepared.cleanup();
      return text;
    },
  },
  pi: {
    key: "PAPERCLIP_PI_PROVIDERS", text: { example: { baseUrl: "https://example.test", headers } },
    write: async (env: Record<string, string>) => {
      const prepared = await preparePiRuntimeConfig({ env });
      const text = await fs.readFile(path.join(prepared.agentConfigDir!, "models.json"), "utf8");
      await prepared.cleanup();
      return text;
    },
  },
  codex: {
    key: "PAPERCLIP_CODEX_PROVIDERS",
    text: { providers: { example: { name: "example", base_url: "https://example.test", http_headers: headers } }, model_provider: "example" },
    write: async (env: Record<string, string>) => {
      const prepared = await prepareCodexRuntimeConfig({ env, codexHome: root });
      const text = await fs.readFile(path.join(root, "config.toml"), "utf8");
      await prepared.cleanup();
      return text;
    },
  },
};

describe.each(Object.entries(ADAPTERS))("%s provider setting placeholders", (_name, adapter) => {
  const text = JSON.stringify(adapter.text);

  it.each([true, false])("a setting from the run uses the server's values only without the restriction (restricted %s)", async (restricted) => {
    restore = setHostProcessRestriction(() => restricted);
    const written = await adapter.write({ [adapter.key]: text, EXAMPLE_RUN_ONLY: RUN_VALUE });
    expect(written.includes(SERVER_VALUE)).toBe(!restricted);
    expect(written.includes("{env:EXAMPLE_SERVER_ONLY}")).toBe(restricted);
    expect(written).toContain(RUN_VALUE);
    expect(written).toContain("{env:EXAMPLE_MISSING}");
  });

  it("a setting from the server keeps the server's values on a restricted instance", async () => {
    restore = setHostProcessRestriction(() => true);
    vi.stubEnv(adapter.key, text);
    const written = await adapter.write({ EXAMPLE_RUN_ONLY: RUN_VALUE });
    expect(written).toContain(SERVER_VALUE);
    expect(written).toContain(RUN_VALUE);
  });

  it("the same text sent by the run does not count as the server's setting", async () => {
    restore = setHostProcessRestriction(() => true);
    vi.stubEnv(adapter.key, text);
    expect(await adapter.write({ [adapter.key]: text })).not.toContain(SERVER_VALUE);
  });
});
