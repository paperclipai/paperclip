import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSameOrigin,
  HOSTED_RESERVED_LABELS_ENV,
  HOSTED_SHARED_STAGING_HOSTS_ENV,
  HOSTED_SHARED_STAGING_HOSTS_NONE,
  HOSTED_TEST_DOMAIN_SUFFIXES_ENV,
  hostedTarget,
} from "./hosted-guard.js";
import { isHostedCommand, parseHostedCommand } from "./hosted-config.js";
import { HostedApi, hostedToken } from "./hosted-api.js";

const approved = "release-proof-1.staging.example.test";
const sharedStaging = "shared.staging.example.test";
const testEnv: NodeJS.ProcessEnv = {
  [HOSTED_TEST_DOMAIN_SUFFIXES_ENV]: "staging.example.test,test.example.test",
  [HOSTED_SHARED_STAGING_HOSTS_ENV]: sharedStaging,
};

describe("hosted target guard", () => {
  it("fails closed when allowed test domain suffixes are unset or misconfigured", () => {
    expect(() => hostedTarget(`https://${approved}`, approved, {})).toThrow(/PAPERCLIP_HOSTED_TEST_DOMAIN_SUFFIXES/);
    expect(() => hostedTarget(`https://${approved}`, approved, { [HOSTED_TEST_DOMAIN_SUFFIXES_ENV]: "  " })).toThrow(/PAPERCLIP_HOSTED_TEST_DOMAIN_SUFFIXES/);
    for (const bad of ["*.example.test", "test", "https://staging.example.test", "staging.example.test,bad"]) {
      expect(
        () => hostedTarget(`https://${approved}`, approved, { [HOSTED_TEST_DOMAIN_SUFFIXES_ENV]: bad }),
        bad,
      ).toThrow(/invalid domain suffix/);
    }
  });

  it("fails closed when shared staging exclusions are unset, blank, or malformed", () => {
    for (const unset of [undefined, "", "   "]) {
      const envWithoutShared: NodeJS.ProcessEnv = {
        [HOSTED_TEST_DOMAIN_SUFFIXES_ENV]: "staging.example.test,test.example.test",
        ...(unset !== undefined ? { [HOSTED_SHARED_STAGING_HOSTS_ENV]: unset } : {}),
      };
      expect(() => hostedTarget(`https://${sharedStaging}`, sharedStaging, envWithoutShared)).toThrow(
        /PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS/,
      );
      expect(() => hostedTarget(`https://${approved}`, approved, envWithoutShared)).toThrow(
        /PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS/,
      );
    }
    expect(
      hostedTarget(`https://${approved}`, approved, {
        [HOSTED_TEST_DOMAIN_SUFFIXES_ENV]: "staging.example.test,test.example.test",
        [HOSTED_SHARED_STAGING_HOSTS_ENV]: HOSTED_SHARED_STAGING_HOSTS_NONE,
      }),
    ).toEqual({ baseUrl: `https://${approved}`, host: approved });
    for (const bad of [
      `https://${sharedStaging}`,
      "single-label",
      `*.staging.example.test`,
      `${sharedStaging},https://other.test`,
      `${HOSTED_SHARED_STAGING_HOSTS_NONE},${sharedStaging}`,
    ]) {
      expect(
        () => hostedTarget(`https://${sharedStaging}`, sharedStaging, {
          ...testEnv,
          [HOSTED_SHARED_STAGING_HOSTS_ENV]: bad,
        }),
        bad,
      ).toThrow(/PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS/);
      expect(
        () => hostedTarget(`https://${approved}`, approved, {
          ...testEnv,
          [HOSTED_SHARED_STAGING_HOSTS_ENV]: bad,
        }),
        bad,
      ).toThrow(/PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS/);
    }
    for (const bad of ["admin.staging", "*", "bad label"]) {
      expect(
        () => hostedTarget(`https://${approved}`, approved, {
          ...testEnv,
          [HOSTED_RESERVED_LABELS_ENV]: bad,
        }),
        bad,
      ).toThrow(/PAPERCLIP_HOSTED_RESERVED_LABELS/);
    }
  });

  it("accepts one explicitly allowed single-stack staging or test host", () => {
    expect(hostedTarget(`https://${approved}`, approved, testEnv)).toEqual({ baseUrl: `https://${approved}`, host: approved });
    expect(hostedTarget(`https://${approved.toUpperCase()}/`, approved, testEnv).host).toBe(approved);
    expect(hostedTarget("https://load-check-2.test.example.test", "load-check-2.test.example.test", testEnv).host)
      .toBe("load-check-2.test.example.test");
  });

  it("refuses a missing URL, a missing or different allow flag, and anything but a bare https origin", () => {
    expect(() => hostedTarget(undefined, approved, testEnv)).toThrow(/--hosted-base-url/);
    expect(() => hostedTarget(`https://${approved}`, undefined, testEnv)).toThrow(/--hosted-allow/);
    expect(() => hostedTarget(`https://${approved}`, "other-stack.staging.example.test", testEnv)).toThrow(/does not match/);
    expect(() => hostedTarget(`http://${approved}`, approved, testEnv)).toThrow(/https/);
    expect(() => hostedTarget(`https://${approved}/api`, approved, testEnv)).toThrow(/bare origin/);
    expect(() => hostedTarget(`https://${approved}:8443`, approved, testEnv)).toThrow(/bare origin/);
    expect(() => hostedTarget(`https://user:pw@${approved}`, approved, testEnv)).toThrow(/bare origin/);
  });

  it("refuses the shared staging instance even when it is allowed explicitly", () => {
    expect(() => hostedTarget(`https://${sharedStaging}`, sharedStaging, testEnv)).toThrow(/shared staging instance/);
  });

  it("refuses production, the fleet admin, Cloud and any host outside configured test suffixes", () => {
    for (const host of ["example.test", "app.example.test", "acme.example.test", "admin-staging.example.test", "my-staging.example.test",
      "admin.staging.example.test", "my.staging.example.test", "a.b.staging.example.test", "evil.staging.example.test.attacker.test", "localhost", "example.com"]) {
      expect(() => hostedTarget(`https://${host}`, host, testEnv), host).toThrow(/refused/);
    }
  });

  it("keeps every request on the allowed origin", async () => {
    const target = hostedTarget(`https://${approved}`, approved, testEnv);
    expect(() => assertSameOrigin(target, `https://${sharedStaging}/api/health`)).toThrow(/Refusing/);
    expect(() => assertSameOrigin(target, `https://${approved}/api/health`)).not.toThrow();
    const seen: string[] = [];
    const api = new HostedApi(target, "t", 1_000, (async (url: string) => { seen.push(url); return new Response("{}", { status: 200 }); }) as typeof fetch);
    await api.get("/api/health");
    await expect(api.get(`@${sharedStaging}/api/health`)).rejects.toThrow(/Refusing/);
    expect(seen).toEqual([`https://${approved}/api/health`]);
  });

  it("takes the board token from the environment or the CLI store for exactly this host, and names what is missing", async () => {
    const target = hostedTarget(`https://${approved}`, approved, testEnv);
    const dir = await mkdtemp(path.join(os.tmpdir(), "hosted-auth-"));
    const store = path.join(dir, "auth.json");
    await writeFile(store, JSON.stringify({ credentials: { [`https://${sharedStaging}`]: { token: "other" }, [`https://${approved}`]: { token: "mine" } } }));
    expect(hostedToken(target, {}, [path.join(dir, "missing.json"), store])).toBe("mine");
    expect(hostedToken(target, { PAPERCLIP_HOSTED_TOKEN: "env" }, [store])).toBe("env");
    expect(() => hostedToken(hostedTarget("https://other-stack.staging.example.test", "other-stack.staging.example.test", testEnv), {}, [store])).toThrow(/No board sign-in/);
    await rm(dir, { recursive: true, force: true });
  });

  it("only enters hosted mode with the hosted flags and refuses a mismatched command", () => {
    expect(isHostedCommand(["--env", "local"])).toBe(false);
    expect(isHostedCommand([`--hosted-base-url=https://${approved}`])).toBe(true);
    expect(() => parseHostedCommand(["--hosted-base-url", `https://${sharedStaging}`, "--hosted-allow", sharedStaging], new Date("2026-11-12T17:30:00Z"), testEnv)).toThrow(/refused/);
    expect(() => parseHostedCommand(["--hosted-base-url", `https://${approved}`, "--hosted-allow", approved, "--hosted-cleanup-only"], new Date("2026-11-12T17:30:00Z"), testEnv)).toThrow(/--hosted-label/);
    expect(() => parseHostedCommand(["--hosted-base-url", `https://${approved}`, "--hosted-allow", approved, "--hosted-releases", "0"], new Date("2026-11-12T17:30:00Z"), testEnv)).toThrow(/--hosted-tasks/);
    const parsed = parseHostedCommand(["--hosted-base-url", `https://${approved}`, "--hosted-allow", approved], new Date("2026-11-12T17:30:00Z"), testEnv);
    expect(parsed).toMatchObject({ mode: "run", label: "rc-hosted-202611121730", releases: 3, concurrency: 5, ratio: [["opencode", 100]], turnMinutes: [5, 15] });
  });
});
