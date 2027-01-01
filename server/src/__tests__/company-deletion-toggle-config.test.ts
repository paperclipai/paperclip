import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../config.js";

afterEach(() => { vi.unstubAllEnvs(); });

it.each([
  ["local_trusted", undefined, { companyDeletionEnabled: true, companyDeletionDisabled: false }],
  ["authenticated", undefined, { companyDeletionEnabled: false, companyDeletionDisabled: false }],
  ["local_trusted", "false", { companyDeletionEnabled: false, companyDeletionDisabled: true }],
  ["authenticated", "false", { companyDeletionEnabled: false, companyDeletionDisabled: true }],
  ["authenticated", "true", { companyDeletionEnabled: true, companyDeletionDisabled: false }],
])("company deletion toggle in %s mode, set to %s", (mode, value, expected) => {
  vi.stubEnv("PAPERCLIP_CONFIG", path.join(os.tmpdir(), `paperclip-company-deletion-${process.pid}.json`));
  vi.stubEnv("PAPERCLIP_DEPLOYMENT_MODE", mode);
  vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", "private");
  vi.stubEnv("PAPERCLIP_BIND", "loopback");
  vi.stubEnv("HOST", "127.0.0.1");
  vi.stubEnv("PAPERCLIP_ENABLE_COMPANY_DELETION", value);
  expect(loadConfig()).toMatchObject(expected);
});
