/**
 * esbuild configuration for building the paperclipai CLI for npm.
 *
 * Bundles all workspace packages (@paperclipai/*) into a single file.
 * External npm packages remain as regular dependencies.
 */

import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledCliNpmDependencies } from "../scripts/cli-bundled-npm-dependencies.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

// Workspace packages whose code should be bundled into the CLI.
// Note: "server" is excluded — it's published separately and resolved at runtime.
const workspacePaths = [
  "cli",
  "packages/db",
  "packages/shared",
  "packages/adapter-utils",
  "packages/adapters/claude-local",
  "packages/adapters/codex-local",
  "packages/adapters/hermes-gateway",
  "packages/adapters/hermes",
  "packages/adapters/openclaw-gateway",
];

// Workspace packages that should NOT be bundled — they'll be published
// to npm and resolved at runtime (e.g. @paperclipai/server uses dynamic import).
const externalWorkspacePackages = new Set([
  "@paperclipai/server",
]);

// Collect all external (non-workspace) npm package names
const externals = new Set();
for (const p of workspacePaths) {
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, p, "package.json"), "utf8"));
  for (const name of Object.keys(pkg.dependencies || {})) {
    if (externalWorkspacePackages.has(name)) {
      externals.add(name);
    } else if (!name.startsWith("@paperclipai/") && !bundledCliNpmDependencies.has(name)) {
      externals.add(name);
    }
  }
  for (const name of Object.keys(pkg.optionalDependencies || {})) {
    externals.add(name);
  }
}
// Also add all published workspace packages as external
for (const name of externalWorkspacePackages) {
  externals.add(name);
}

if (bundledCliNpmDependencies.has("embedded-postgres")) {
  const requireFromDb = createRequire(resolve(repoRoot, "packages/db/package.json"));
  const embeddedPostgresRoot = dirname(requireFromDb.resolve("embedded-postgres"));
  const embeddedPostgresPackage = JSON.parse(
    readFileSync(resolve(embeddedPostgresRoot, "..", "package.json"), "utf8"),
  );
  for (const name of Object.keys(embeddedPostgresPackage.optionalDependencies ?? {})) {
    externals.add(name);
  }
}

export function emitSdkTypes() {
  const sharedDist = resolve(repoRoot, "packages/shared/dist");
  const cliDist = resolve(__dirname, "dist");
  const sdkTypesDir = resolve(cliDist, "sdk-types");
  rmSync(sdkTypesDir, { recursive: true, force: true });
  mkdirSync(resolve(sdkTypesDir, "headless"), { recursive: true });
  mkdirSync(resolve(sdkTypesDir, "sdk"), { recursive: true });

  cpSync(resolve(sharedDist, "constants.d.ts"), resolve(sdkTypesDir, "constants.d.ts"));
  cpSync(resolve(sharedDist, "headless"), resolve(sdkTypesDir, "headless"), {
    recursive: true,
    filter: (src) =>
      statSync(src).isDirectory() ||
      (src.endsWith(".d.ts") && !src.endsWith(".test.d.ts")),
  });
  for (const name of ["client.d.ts", "env.d.ts", "lite.d.ts", "sse.d.ts", "types.d.ts"]) {
    cpSync(resolve(sharedDist, "sdk", name), resolve(sdkTypesDir, "sdk", name));
  }
  writeFileSync(
    resolve(cliDist, "sdk.d.ts"),
    'export * from "./sdk-types/sdk/lite.js";\n',
    "utf8",
  );
}

/** @type {import('esbuild').BuildOptions} */
export default {
  entryPoints: {
    index: "src/index.ts",
    sdk: "src/sdk.ts",
  },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outdir: "dist",
  banner: { js: "#!/usr/bin/env node" },
  external: [...externals].sort(),
  treeShaking: true,
  sourcemap: true,
};
