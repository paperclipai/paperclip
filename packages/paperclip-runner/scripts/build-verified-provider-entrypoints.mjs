import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { builtinModules } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stagingRoot = join(packageRoot, ".build-staging");

export const verifiedProviderEntrypoints = Object.freeze([
  Object.freeze({
    name: "cursor-cloud-app-server-proxy",
    source: resolve(packageRoot, "src/cli/cursor-cloud-app-server-proxy.ts"),
    output: resolve(packageRoot, "dist/cli/cursor-cloud-app-server-proxy.js"),
    verifiedOutput: resolve(packageRoot, "dist/cli/cursor-cloud-app-server-proxy.cjs"),
  }),
  Object.freeze({
    name: "kimi-metadata-probe",
    source: resolve(packageRoot, "src/cli/kimi-metadata-probe.ts"),
    output: resolve(packageRoot, "dist/cli/kimi-metadata-probe.js"),
    verifiedOutput: resolve(packageRoot, "dist/cli/kimi-metadata-probe.cjs"),
  }),
  Object.freeze({
    name: "copilot-metadata-probe",
    source: resolve(packageRoot, "src/cli/copilot-metadata-probe.ts"),
    output: resolve(packageRoot, "dist/cli/copilot-metadata-probe.js"),
    verifiedOutput: resolve(packageRoot, "dist/cli/copilot-metadata-probe.cjs"),
  }),
  Object.freeze({
    name: "provision-antigravity",
    source: resolve(packageRoot, "scripts/provision-antigravity.mjs"),
    output: resolve(packageRoot, "dist/cli/provision-antigravity.js"),
    verifiedOutput: resolve(packageRoot, "dist/cli/provision-antigravity.cjs"),
  }),
  Object.freeze({
    name: "provision-antigravity-cli",
    source: resolve(packageRoot, "scripts/provision-antigravity-cli.mjs"),
    output: resolve(packageRoot, "dist/cli/provision-antigravity-cli.js"),
    verifiedOutput: resolve(packageRoot, "dist/cli/provision-antigravity-cli.cjs"),
  }),
  Object.freeze({
    name: "provision-cursor",
    source: resolve(packageRoot, "scripts/provision-cursor.mjs"),
    output: resolve(packageRoot, "dist/cli/provision-cursor.js"),
    verifiedOutput: resolve(packageRoot, "dist/cli/provision-cursor.cjs"),
  }),
  Object.freeze({
    name: "acpx-runtime-sidecar",
    source: resolve(packageRoot, "src/cli/acpx-runtime-sidecar.ts"),
    output: resolve(packageRoot, "dist/cli/acpx-runtime-sidecar.js"),
    verifiedOutput: resolve(packageRoot, "dist/cli/acpx-runtime-sidecar.cjs"),
    preserveUnminifiedLayout: true,
  }),
  Object.freeze({
    name: "opencode-app-server-proxy",
    source: resolve(packageRoot, "src/cli/opencode-app-server-proxy.ts"),
    output: resolve(packageRoot, "dist/cli/opencode-app-server-proxy.js"),
    verifiedOutput: resolve(
      packageRoot,
      "dist/cli/opencode-app-server-proxy.cjs",
    ),
  }),
]);

const nodeBuiltins = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);

function assertSelfContainedBundle(entrypoint, result) {
  const outputs = Object.entries(result.metafile.outputs).filter(
    ([, output]) => output.entryPoint !== undefined,
  );
  if (outputs.length !== 1) {
    throw new Error(
      `${entrypoint.name} bundle emitted ${outputs.length} entrypoint outputs instead of one`,
    );
  }
  const imports = outputs[0][1].imports;
  for (const dependency of imports) {
    if (!dependency.external || !nodeBuiltins.has(dependency.path)) {
      throw new Error(
        `${entrypoint.name} bundle retained a non-builtin import: ${dependency.path}`,
      );
    }
  }
}

async function replaceFile(destination, stage) {
  const outputDirectory = dirname(destination);
  const stagingDirectory = destination.startsWith(packageRoot + sep) ? stagingRoot : outputDirectory;
  await Promise.all([mkdir(outputDirectory, { recursive: true }), mkdir(stagingDirectory, { recursive: true })]);
  const staged = join(stagingDirectory, `.${basename(destination)}.${randomUUID()}.tmp`);
  try {
    const value = await stage(staged);
    await renameIntoPlace(staged, destination);
    return value;
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
}

async function renameIntoPlace(staged, destination) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(staged, destination);
      return;
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 20 || !["EACCES", "EBUSY", "EPERM"].includes(error.code)) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, attempt * 10));
    }
  }
}

async function copyFileAtomic(source, destination) {
  const { mode } = await stat(source);
  await replaceFile(destination, async (staged) => {
    await copyFile(source, staged);
    await chmod(staged, mode);
  });
}

async function copyTreeAtomic(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) await copyTreeAtomic(from, to);
    else if (entry.isFile()) await copyFileAtomic(from, to);
    else throw new Error(`Unsupported provider source entry: ${from}`);
  }
}

async function buildOutput(options, write, prepare) {
  if (!write) return build({ ...options, write: false });
  return replaceFile(options.outfile, async (outfile) => {
    const result = await build({ ...options, outfile, write: true });
    await prepare?.(outfile);
    return result;
  });
}

export async function bundleVerifiedProviderEntrypoints({ write = true } = {}) {
  if (write) {
    await copyTreeAtomic(resolve(packageRoot, "src/providers"), resolve(packageRoot, "dist/providers"));
    await copyFileAtomic(resolve(packageRoot, "cursor-distributions.json"), resolve(packageRoot, "dist/cursor-distributions.json"));
    await copyFileAtomic(resolve(packageRoot, "antigravity-distributions.json"), resolve(packageRoot, "dist/antigravity-distributions.json"));
    // Pins only: the CLI itself is fetched from Google at setup time, never packed.
    await copyFileAtomic(resolve(packageRoot, "antigravity-cli-distributions.json"), resolve(packageRoot, "dist/antigravity-cli-distributions.json"));
    await copyFileAtomic(resolve(packageRoot, "scripts/patch-antigravity-runtime.admission.py"), resolve(packageRoot, "dist/cli/patch-antigravity-runtime.admission.py"));
  }
  const results = await Promise.all(
    verifiedProviderEntrypoints.map(async (entrypoint) => {
      const buildBundle = async (outfile, format) => {
        const result = await buildOutput({
          entryPoints: [entrypoint.source],
          outfile,
          bundle: true,
          platform: "node",
          format,
          target: "node24",
          absWorkingDir: entrypoint.name === "kimi-metadata-probe" ? packageRoot : undefined,
          packages: "bundle",
          splitting: false,
          sourcemap: false,
          legalComments: "none",
          minifyWhitespace: !entrypoint.preserveUnminifiedLayout,
          minifySyntax: !entrypoint.preserveUnminifiedLayout,
          metafile: true,
          treeShaking: true,
          logLevel: "silent",
          banner:
            format === "cjs"
              ? {
                  js: 'const __paperclipVerifiedEntrypointUrl = require("node:url").pathToFileURL(__filename).href;',
                }
              : undefined,
          define:
            format === "cjs"
              ? {
                  "import.meta.dirname": "__dirname",
                  "import.meta.url": "__paperclipVerifiedEntrypointUrl",
                }
              : undefined,
        }, write, async (staged) => {
          if (process.platform !== "win32") await chmod(staged, 0o755);
        });
        assertSelfContainedBundle(entrypoint, result);
        return result;
      };
      const [result, verifiedResult] = await Promise.all([
        buildBundle(entrypoint.output, "esm"),
        buildBundle(entrypoint.verifiedOutput, "cjs"),
      ]);
      return { entrypoint, result, verifiedResult };
    }),
  );
  await Promise.all([bundlePiProvisioner({ write }), bundleKimiProvisioner({ write })]);
  return results;
}

/** Explicit setup tooling; no provider payload is included in the npm tarball. */
export async function bundlePiProvisioner({ write = true, outputRoot = resolve(packageRoot, "dist/cli") } = {}) {
  const entrypoint = { name: "provision-pi", source: resolve(packageRoot, "scripts/provision-pi.mjs") };
  const result = await buildOutput({
    entryPoints: [entrypoint.source], outfile: resolve(outputRoot, "provision-pi.cjs"),
    bundle: true, platform: "node", format: "cjs", target: "node24", packages: "bundle",
    splitting: false, sourcemap: false, legalComments: "none", metafile: true,
    treeShaking: true, logLevel: "silent",
    banner: { js: 'const __paperclipVerifiedEntrypointUrl = require("node:url").pathToFileURL(__filename).href;' },
    define: { "import.meta.dirname": "__dirname", "import.meta.url": "__paperclipVerifiedEntrypointUrl" },
  }, write);
  assertSelfContainedBundle(entrypoint, result);
  if (write) {
    const inputs = resolve(outputRoot, "pi-provision-inputs");
    for (const [source, name] of [
      ["scripts/pi-distribution/package.json", "package.json"],
      ["scripts/pi-distribution/package-lock.json", "package-lock.json"],
      ["../../patches/pi-acp@0.0.33.patch", "pi-acp.patch"],
      ["src/drivers/acpx/pi-acp-runtime.ts", "pi-acp-runtime.ts"],
      ["src/drivers/acpx/pi-runtime-extension.ts", "pi-runtime-extension.ts"],
    ]) await copyFileAtomic(resolve(packageRoot, source), resolve(inputs, name));
  }
  return result;
}

export async function bundleKimiProvisioner({ write = true, outputRoot = resolve(packageRoot, "dist/cli") } = {}) {
  const entrypoint = { name: "provision-kimi", source: resolve(packageRoot, "scripts/provision-kimi.mjs") };
  const result = await buildOutput({
    entryPoints: [entrypoint.source], outfile: resolve(outputRoot, "provision-kimi.cjs"),
    bundle: true, platform: "node", format: "cjs", target: "node24", packages: "bundle",
    splitting: false, sourcemap: false, legalComments: "none", metafile: true,
    treeShaking: true, logLevel: "silent",
    banner: { js: 'const __paperclipVerifiedEntrypointUrl = require("node:url").pathToFileURL(__filename).href;' },
    define: { "import.meta.dirname": "__dirname", "import.meta.url": "__paperclipVerifiedEntrypointUrl" },
  }, write);
  assertSelfContainedBundle(entrypoint, result);
  if (write) {
    const inputs = resolve(outputRoot, "kimi-provision-inputs");
    for (const [source, name] of [
      ["scripts/kimi-distribution/package.json", "package.json"],
      ["scripts/kimi-distribution/package-lock.json", "package-lock.json"],
    ]) await copyFileAtomic(resolve(packageRoot, source), resolve(inputs, name));
  }
  return result;
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : null;
if (invokedPath === import.meta.url) {
  await bundleVerifiedProviderEntrypoints();
}
