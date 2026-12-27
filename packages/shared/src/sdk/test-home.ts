import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

export function isolateSdkHome() {
  const home = mkdtempSync(join(tmpdir(), "paperclip-test-home-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("PAPERCLIP_HOME", join(home, ".paperclip"));
  for (const name of ["API_KEY", "API_URL", "AUTH_STORE", "COMPANY_ID", "CONTEXT", "PROFILE"]) {
    vi.stubEnv("PAPERCLIP_" + name, undefined);
  }
  return () => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  };
}
