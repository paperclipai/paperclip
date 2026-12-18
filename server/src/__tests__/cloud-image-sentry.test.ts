import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Soatrix drift guard for the shared production/cloud Sentry packaging.
 * Both images ship the audited optional peer, while the server still loads
 * it only with an effective backend DSN. The isolated install must precede
 * production, copy into the real server module tree exactly once, retain
 * manifest-derived version selection and verify runtime resolution.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");
const workflow = readFileSync(path.join(repoRoot, ".github", "retired-workflows", "release.yml"), "utf8");
const serverPackageJson = JSON.parse(
  readFileSync(path.join(repoRoot, "server", "package.json"), "utf8"),
) as { peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }> };

const declaredVersion = serverPackageJson.peerDependencies?.["@sentry/node"];

function stageBody(stageName: string): string {
  const froms = [...dockerfile.matchAll(/^FROM .*$/gm)];
  const start = froms.findIndex((match) => new RegExp(`\\bAS ${stageName}\\s*$`).test(match[0]));
  expect(start, `Dockerfile must declare a '${stageName}' stage`).toBeGreaterThanOrEqual(0);
  return dockerfile.slice(froms[start].index ?? 0, froms[start + 1]?.index ?? dockerfile.length);
}

const probeSource = readFileSync(
  path.join(repoRoot, "scripts", "assert-cloud-image-sentry.mjs"),
  "utf8",
);

/**
 * Build a throwaway directory that stands in for the image's `/app/server`
 * directory: a copy of the probe script (module resolution walks from a
 * script's own location, so the copy must sit where the fake `server`
 * directory expects it), a minimal but real `@sentry/node` package, and,
 * when `withTsxLoader` is true, a symbolic link at `node_modules/tsx` that
 * mirrors the real workspace install (a link out to a separate store
 * directory holding `dist/loader.mjs`). Omitting the link stands in for the
 * Sentry copy removing or shadowing it.
 */
function buildFakeServerDir(withTsxLoader: boolean) {
  const root = mkdtempSync(path.join(tmpdir(), "cloud-image-sentry-probe-"));
  const serverDir = path.join(root, "server");
  const sentryDir = path.join(serverDir, "node_modules", "@sentry", "node");
  mkdirSync(sentryDir, { recursive: true });
  writeFileSync(
    path.join(sentryDir, "package.json"),
    JSON.stringify({ name: "@sentry/node", version: "9.9.9", type: "module", main: "index.mjs" }),
  );
  writeFileSync(path.join(sentryDir, "index.mjs"), "export {};\n");

  if (withTsxLoader) {
    const tsxStoreDist = path.join(root, "tsx-store", "dist");
    mkdirSync(tsxStoreDist, { recursive: true });
    writeFileSync(path.join(tsxStoreDist, "loader.mjs"), "export {};\n");
    symlinkSync(path.join("..", "..", "tsx-store"), path.join(serverDir, "node_modules", "tsx"));
  }

  const probeCopy = path.join(serverDir, "probe.mjs");
  writeFileSync(probeCopy, probeSource);
  return { root, probeCopy };
}

function runProbe(probeCopy: string) {
  return spawnSync(process.execPath, [probeCopy], { encoding: "utf8" });
}

describe("production and cloud image Sentry install", () => {
  it("declares @sentry/node as an optional peer in server/package.json", () => {
    expect(
      declaredVersion,
      "server/package.json must declare @sentry/node as an optional peer",
    ).toBeTruthy();
    expect(serverPackageJson.peerDependenciesMeta?.["@sentry/node"]?.optional).toBe(true);
    expect(declaredVersion).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
  });

  it("installs the audited SDK in a shared stage before production", () => {
    const stages = [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)];
    const installIndex = stages.findIndex((stage) => stage[1] === "cloud-server-deps");
    const productionIndex = stages.findIndex((stage) => stage[1] === "production");
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(productionIndex).toBeGreaterThan(installIndex);
    const install = dockerfile.slice(stages[installIndex].index, stages[installIndex + 1]?.index ?? dockerfile.length);
    expect(install).toContain("FROM base AS cloud-server-deps");
    expect(install).toContain("COPY server/package.json /app/server/");
    expect(install).toContain("for name in @sentry/node $CLOUD_BUNDLED_SERVER_DEPS");
    expect(install).toContain("peerDependencies");
    expect(install).toContain("peerDependenciesMeta");
    expect(install).toContain("meta.optional!==true");
    expect(install).toContain("pnpm add --ignore-workspace");
  });

  it("keeps the isolated store out of server/node_modules/.pnpm so ACPX providers stay admissible", () => {
    // A server/node_modules/.pnpm makes the Runner treat the server as a self-rooted
    // deployment and refuse Claude, Codex and Grok, whose packages live in the
    // workspace store (production failure, 2026-12-05).
    const stages = [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)];
    const installIndex = stages.findIndex((stage) => stage[1] === "cloud-server-deps");
    const install = dockerfile.slice(stages[installIndex].index, stages[installIndex + 1]?.index ?? dockerfile.length);
    const add = install.match(/pnpm add [^\n]*/)?.[0] ?? "";
    const store = /--config\.virtual-store-dir=(\S+)/.exec(add)?.[1];
    expect(store, "the isolated install must name its own virtual store").toBeTruthy();
    expect(store!.split("/").at(-1)).not.toBe(".pnpm");
    expect(install).toContain("test ! -e node_modules/.pnpm");
    const verify = stageBody("production-app-verify");
    const copy = verify.indexOf("--from=cloud-server-deps");
    const guard = verify.indexOf("RUN test ! -e /app/server/node_modules/.pnpm");
    expect(copy).toBeGreaterThanOrEqual(0);
    expect(guard).toBeGreaterThan(copy);
  });

  it("copies the isolated SDK into production and its verify stage after the app files, and lets cloud inherit it", () => {
    const copy = "COPY --link --chown=${USER_UID}:${USER_GID} --from=cloud-server-deps /app/.cloud-server-deps/node_modules /app/server/node_modules";
    const app = "COPY --link --chown=${USER_UID}:${USER_GID} --exclude=node_modules --exclude=**/node_modules --from=build /app /app";
    const packageModules = "COPY --link --chown=${USER_UID}:${USER_GID} --from=prod-deps /package-modules/ /app/";
    for (const name of ["production-app-verify", "production"]) {
      const body = stageBody(name);
      expect(body, name).toContain(copy);
      // Per-package node_modules (including server/node_modules) land first; the
      // SDK is then merged into the server's own module tree.
      expect(body.indexOf(copy), name).toBeGreaterThan(body.indexOf(app));
      expect(body.indexOf(copy), name).toBeGreaterThan(body.indexOf(packageModules));
    }
    expect(dockerfile.match(/^COPY .*--from=cloud-server-deps .*$/gm)).toEqual([copy, copy]);
    const cloud = stageBody("cloud");
    expect(cloud).toContain("FROM production AS cloud");
    expect(cloud).not.toContain("--from=cloud-server-deps");
  });

  it("checks installed version and both runtime resolution modes as an unprivileged user", () => {
    // The check runs in production-app-verify, whose /app is assembled from the
    // same layers as production, so production itself keeps no RUN after the
    // provider-pack check (docker-image-layer-reuse.test.ts).
    const verify = stageBody("production-app-verify");
    expect(verify).toContain("RUN cd /app/server/dist-runtime");
    expect(verify).toContain("gosu 65534:65534 node --input-type=module");
    expect(verify).toContain('createRequire("file:///app/server/dist-runtime/index.mjs")');
    expect(verify).toContain('require.resolve("@sentry/node")');
    expect(verify).toContain('peerDependencies["@sentry/node"]');
    expect(verify).toContain("assert.equal(pkg.version, expected)");
    expect(verify).toContain('await import("@sentry/node")');
    expect(verify).toContain('assert.equal(typeof sdk.init, "function")');
    expect(verify.indexOf("RUN cd /app/server/dist-runtime")).toBeGreaterThan(verify.indexOf("--from=cloud-server-deps"));
    // production inherits a checked tree: it copies from production-app-verify.
    expect(stageBody("production")).toContain("--from=production-app-verify");
  });

  it("reads the installed version from server/package.json instead of a second hardcoded copy", () => {
    // Matches a literal pin such as "@sentry/node@10.71.0", not a shell
    // variable interpolation such as "@sentry/node@${version}".
    const versionPinPattern = /@sentry\/node@(\d[^\s"'`]*)/g;

    for (const source of [
      { label: "Dockerfile", text: dockerfile },
      { label: "docker workflow", text: workflow },
    ]) {
      for (const match of source.text.matchAll(versionPinPattern)) {
        expect(
          match[1],
          `${source.label} pins @sentry/node@${match[1]}, which must equal the declared ` +
            `optional peer version ${declaredVersion}`,
        ).toBe(declaredVersion);
      }
    }
  });

  it("declares the CLOUD_BUNDLED_SERVER_DEPS build argument with a default that names @sentry/node", () => {
    const argPattern = /^ARG\s+CLOUD_BUNDLED_SERVER_DEPS="([^"]*)"/m;
    const match = dockerfile.match(argPattern);
    expect(
      match,
      "the Dockerfile must declare ARG CLOUD_BUNDLED_SERVER_DEPS with a quoted default value",
    ).not.toBeNull();

    const names = (match?.[1] ?? "").split(/\s+/).filter(Boolean);
    expect(
      names,
      "the CLOUD_BUNDLED_SERVER_DEPS default must name @sentry/node",
    ).toContain("@sentry/node");
  });

  it("declares no committed manifest that re-states the version", () => {
    expect(
      existsSync(path.join(repoRoot, "docker", "cloud-server-deps")),
      "docker/cloud-server-deps must not exist; the version has one home, " +
        "server/package.json's peerDependencies block",
    ).toBe(false);
  });
});

describe("cloud image Sentry probe: the server's tsx loader", () => {
  it("exits non-zero and names the loader path when server/node_modules/tsx does not resolve", () => {
    const { root, probeCopy } = buildFakeServerDir(false);
    try {
      const result = runProbe(probeCopy);
      expect(result.status, "the probe must fail loudly, not boot a broken image").not.toBe(0);
      expect(
        result.stderr,
        "the error must name the exact path the production CMD boots through",
      ).toContain(path.join("node_modules", "tsx", "dist", "loader.mjs"));
      expect(result.stdout, "a failed probe must not print a version string").toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still prints only the installed @sentry/node version when the loader resolves", () => {
    const { root, probeCopy } = buildFakeServerDir(true);
    try {
      const result = runProbe(probeCopy);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("9.9.9");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
