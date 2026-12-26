import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * Drift guard for the layers of the production image that must stay identical
 * between commits.
 *
 * Installed dependencies (~2.9 GB) and the large provider-pack binaries
 * (~2.5 GB) change only when the lockfile or a provider version changes. When
 * they shared a layer with files that change on every commit, each master
 * build pushed about 3.5 GB of unchanged bytes and each deploy pulled them.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");

function stageBody(stageName: string): string {
  const froms = [...dockerfile.matchAll(/^FROM .*$/gm)];
  const startIdx = froms.findIndex((m) => new RegExp(`\\bAS ${stageName}\\s*$`).test(m[0]));
  expect(startIdx, `Dockerfile must declare a '${stageName}' stage`).toBeGreaterThanOrEqual(0);
  return dockerfile.slice(froms[startIdx].index ?? 0, froms[startIdx + 1]?.index ?? dockerfile.length);
}

function instructions(body: string, keyword: string): string[] {
  return body
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .filter((line) => line.toUpperCase().startsWith(`${keyword} `));
}

function copiesFrom(body: string, stage: string): string[] {
  return instructions(body, "COPY").filter((line) => line.split(/\s+/).includes(`--from=${stage}`));
}

it("copies installed dependencies and static assets as linked layers before the per-commit app files", () => {
  const build = stageBody("build");
  expect(
    /^FROM deps AS build\b/m.test(build),
    "build stage should inherit directly from deps instead of copying 2.9 GB of node_modules across stages",
  ).toBe(true);
  expect(
    copiesFrom(build, "deps"),
    "build stage should not redundantly COPY --from=deps when inheriting from deps",
  ).toHaveLength(0);

  const production = stageBody("production");
  const copies = instructions(production, "COPY");
  const dependencies = copies.findIndex((line) =>
    line.includes("--link") && line.includes("--from=prod-deps") && / \/app\/node_modules \/app\/node_modules$/.test(line));
  const remoteRuntimes = copies.findIndex((line) =>
    line.includes("--link") && line.includes("--from=macos-runner-runtime-install") && / \/opt\/paperclip-runner\/remote-runtimes \/opt\/paperclip-runner\/remote-runtimes$/.test(line));
  const serverProviderAssets = copies.findIndex((line) =>
    line.includes("--link") && line.includes("--from=build") && / \/app\/server\/provider-assets \/app\/server\/provider-assets$/.test(line));
  const app = copies.findIndex((line) => line.includes("--from=build") && / \/app \/app$/.test(line));
  expect(dependencies, "the root node_modules must come from the prod-deps stage with --link").toBeGreaterThanOrEqual(0);
  expect(remoteRuntimes, "remote runtimes must use --link before /app so overlay2 pull chainID stays stable").toBeGreaterThan(dependencies);
  expect(serverProviderAssets, "pinned server provider-assets must use --link before /app").toBeGreaterThan(dependencies);
  expect(app, "the app copy must come after the dependency layer").toBeGreaterThan(dependencies);
  expect(app, "the app copy must come after remote runtimes").toBeGreaterThan(remoteRuntimes);
  expect(app, "the app copy must come after server provider-assets").toBeGreaterThan(serverProviderAssets);
  expect(copies[app]).toContain("--exclude=node_modules");
  expect(copies[app]).toContain("--exclude=**/node_modules");
  expect(copies[app]).toContain("--exclude=server/provider-assets");
  const packageModules = copies.findIndex((line) => line.includes("--from=prod-deps") && line.includes("/package-modules/"));
  expect(packageModules, "per-package node_modules must come from prod-deps").toBeGreaterThan(app);

  const appVerify = stageBody("production-app-verify");
  const verifyCopies = instructions(appVerify, "COPY");
  expect(
    verifyCopies.some((line) => line.includes("/app/server/provider-assets ")),
    "production-app-verify must not pull or unpack the 163 MB server/provider-assets layer",
  ).toBe(false);
  const verifyApp = verifyCopies.findIndex((line) => line.includes("--link") && line.includes("--from=build") && / \/app \/app$/.test(line));
  expect(verifyApp).toBeGreaterThanOrEqual(0);
  expect(verifyCopies[verifyApp]).toContain("--exclude=node_modules");
  expect(verifyCopies[verifyApp]).toContain("--exclude=**/node_modules");
  expect(verifyCopies[verifyApp]).toContain("--exclude=server/provider-assets");

  const normalizedVerify = appVerify.replace(/\\\n\s*/g, " ");
  const prewarmIdx = normalizedVerify.search(/^RUN .*\$\{PAPERCLIP_BUILD_COMMIT\}/m);
  const firstBuildCopyIdx = normalizedVerify.indexOf("--from=build");
  const prodDepsModulesIdx = normalizedVerify.indexOf("--from=prod-deps /app/node_modules /app/node_modules");
  const prodDepsPackagesIdx = normalizedVerify.indexOf("--from=prod-deps /package-modules/ /app/");
  expect(prodDepsModulesIdx).toBeGreaterThanOrEqual(0);
  expect(prodDepsPackagesIdx).toBeGreaterThan(prodDepsModulesIdx);
  expect(
    prewarmIdx,
    "production-app-verify must trigger prod-deps extraction before any --from=build copy so it overlaps with build",
  ).toBeGreaterThan(prodDepsPackagesIdx);
  expect(firstBuildCopyIdx).toBeGreaterThan(prewarmIdx);
});

it("ships runtime dependencies only, never the build and test tooling", () => {
  // Development packages (Storybook, Vite, Vitest, ...) are not needed at
  // runtime, and every one in the image shows up in a container scan.
  const prodDeps = stageBody("prod-deps");
  expect(prodDeps).toMatch(/^FROM deps AS prod-deps\s*$/m);
  const installs = instructions(prodDeps, "RUN").filter((line) => /\bpnpm install\b/.test(line));
  expect(installs).toHaveLength(1);
  const flags = installs[0].slice(installs[0].indexOf("pnpm install")).split(/\s+/);
  expect(flags).toEqual(expect.arrayContaining(["--prod", "--frozen-lockfile", "--offline"]));
  const ui = JSON.parse(readFileSync(path.join(repoRoot, "ui/package.json"), "utf8"));
  expect(flags[flags.indexOf("--filter") + 1]).toBe(`'!${ui.name}'`);
  // pnpm does not prune a workspace install in place, so the stage must start
  // from no node_modules at all.
  expect(installs[0].indexOf("rm -rf")).toBeGreaterThanOrEqual(0);
  expect(installs[0].indexOf("rm -rf")).toBeLessThan(installs[0].indexOf("pnpm install"));

  // Only the prod-deps stage supplies the production root node_modules.
  const production = stageBody("production");
  expect(copiesFrom(production, "deps")).toEqual([]);
  const rootModules = instructions(production, "COPY").filter((line) => / \/app\/node_modules(\/)? /.test(`${line} `));
  expect(rootModules.every((line) => line.includes("--from=prod-deps"))).toBe(true);
});

it("drops native packages built for another C library from the runtime dependencies", () => {
  // pnpm's lockfile has no `libc`, so a glibc install also gets every musl build.
  const prodDeps = stageBody("prod-deps");
  const run = instructions(prodDeps, "RUN").find((line) => /\bpnpm install\b/.test(line)) ?? "";
  const prune = run.indexOf("removeForeignLibcPackagesFromProviderPack(process.cwd(), providerPackLibc())");
  expect(prune, "prod-deps must prune foreign-libc packages").toBeGreaterThan(run.indexOf("pnpm install"));
  expect(instructions(prodDeps, "COPY").some((line) =>
    line.includes("packages/paperclip-runner/scripts/provider-pack-runtime-tree.mjs"))).toBe(true);
});

it("fails the image build when any link under /app dangles", () => {
  for (const stage of ["production-app-verify", "cloud"]) {
    const body = stageBody(stage);
    expect(body, `${stage} must check for dangling links`).toContain("find /app -xtype l");
    const appCopies = [...body.matchAll(/^COPY .* (\/app\S*)$/gm)].map((match) => match.index ?? 0);
    expect(appCopies.length).toBeGreaterThan(0);
    expect(body.indexOf("find /app -xtype l")).toBeGreaterThan(Math.max(...appCopies));
  }
  const production = stageBody("production");
  expect(copiesFrom(production, "production-app-verify").length).toBeGreaterThan(0);
  expect(stageBody("prod-deps")).toContain("/package-modules");
});

it("checks that the managed plugin runtime loader resolves from the production install", () => {
  const server = JSON.parse(readFileSync(path.join(repoRoot, "server/package.json"), "utf8"));
  expect(server.dependencies?.tsx, "server must declare tsx as a runtime dependency").toBeTruthy();

  const root = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  expect(root.scripts.paperclipai).toMatch(/^node server\/node_modules\/tsx\/dist\/cli\.mjs /);

  const appVerify = stageBody("production-app-verify");
  expect(appVerify).toContain("scripts.paperclipai");
  const app = appVerify.indexOf("--from=build /app /app");
  const postBuildRuns = instructions(appVerify.slice(app), "RUN");
  expect(
    postBuildRuns,
    "production-app-verify must execute all post-build checks in a single container invocation",
  ).toHaveLength(1);
  const check = postBuildRuns[0];
  expect(check, "the production-app-verify stage must resolve the managed plugin loader").toContain("resolveBundledPluginRuntimeLoader");
  expect(check).toContain("scripts.paperclipai");
  expect(check).toContain("find /app -xtype l");
  expect(check).toContain("/out/paperclip-runner-build-inputs.json");
  expect(appVerify.indexOf("resolveBundledPluginRuntimeLoader")).toBeGreaterThan(app);
  expect(copiesFrom(stageBody("production"), "production-app-verify")).toEqual([
    "COPY --link --chown=${USER_UID}:${USER_GID} --from=production-app-verify /out/paperclip-runner-build-inputs.json /app/packages/paperclip-runner/node_modules/.cache/paperclip-runner-build-inputs.json",
  ]);
});

it("executes the combined production-app-verify shell check and fails closed on loader, CLI, or dangling-link errors", () => {
  const appVerify = stageBody("production-app-verify");
  const postBuildRun = instructions(appVerify.slice(appVerify.indexOf("--from=build /app /app")), "RUN")[0];
  expect(postBuildRun).toBeDefined();
  const rawScript = postBuildRun.replace(/^RUN(?:\s+--mount=\S+)*\s+/, "");

  const loaderTs = readFileSync(path.join(repoRoot, "server/src/services/bundled-plugin-runtime.ts"), "utf8");
  const loaderJs = stripTypeScriptTypes(loaderTs);

  const hostFindSupportsXtype = spawnSync("find", [tmpdir(), "-maxdepth", "0", "-xtype", "l"], { stdio: "ignore" }).status === 0;

  function runVerifyFixture(options: {
    danglingLink?: boolean;
    missingLoader?: boolean;
    cliExitCode?: number;
  } = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "production-app-verify-"));
    try {
      const appDir = path.join(root, "app");
      const outDir = path.join(root, "out");
      const binDir = path.join(root, "bin");
      mkdirSync(path.join(appDir, "server/dist/services"), { recursive: true });
      mkdirSync(path.join(appDir, "packages/paperclip-runner/node_modules/.cache"), { recursive: true });
      mkdirSync(path.join(appDir, "cli"), { recursive: true });

      writeFileSync(
        path.join(appDir, "package.json"),
        JSON.stringify({ name: "paperclip", scripts: { paperclipai: `"${process.execPath}" cli/entry.mjs` } }),
      );
      writeFileSync(path.join(appDir, "server/package.json"), JSON.stringify({ name: "@paperclipai/server" }));
      writeFileSync(path.join(appDir, "server/dist/services/bundled-plugin-runtime.js"), loaderJs);
      writeFileSync(
        path.join(appDir, "cli/entry.mjs"),
        `if (process.argv[2] !== "--version") process.exit(2); process.exit(${options.cliExitCode ?? 0});\n`,
      );
      writeFileSync(
        path.join(appDir, "packages/paperclip-runner/node_modules/.cache/paperclip-runner-build-inputs.json"),
        '{"digest":"verified"}\n',
      );

      if (!options.missingLoader) {
        const tsxStore = path.join(appDir, "node_modules/.pnpm/tsx/dist");
        mkdirSync(tsxStore, { recursive: true });
        writeFileSync(path.join(tsxStore, "loader.mjs"), "export {};\n");
        mkdirSync(path.join(appDir, "server/node_modules"), { recursive: true });
        symlinkSync("../../node_modules/.pnpm/tsx", path.join(appDir, "server/node_modules/tsx"));
      }

      if (options.danglingLink) {
        symlinkSync("does-not-exist", path.join(appDir, "dangling-link"));
      }

      let envPath = process.env.PATH ?? "";
      if (!hostFindSupportsXtype) {
        mkdirSync(binDir, { recursive: true });
        const findShim = path.join(binDir, "find");
        writeFileSync(
          findShim,
          `#!${process.execPath}\n` +
            `const fs = require("node:fs"); const path = require("node:path");\n` +
            `const root = process.argv[2];\n` +
            `function walk(dir) {\n` +
            `  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {\n` +
            `    const full = path.join(dir, ent.name);\n` +
            `    const st = fs.lstatSync(full);\n` +
            `    if (st.isSymbolicLink()) { if (!fs.existsSync(full)) console.log(full); }\n` +
            `    else if (st.isDirectory()) walk(full);\n` +
            `  }\n` +
            `}\n` +
            `walk(root);\n`,
        );
        chmodSync(findShim, 0o755);
        envPath = `${binDir}${path.delimiter}${envPath}`;
      }

      const script = rawScript
        .replaceAll("/tmp/paperclip-dangling-links", path.join(root, "dangling-links"))
        .replaceAll("/app", appDir)
        .replaceAll("/out", outDir);
      const result = spawnSync("sh", ["-c", script], {
        encoding: "utf8",
        env: { ...process.env, PATH: envPath },
        timeout: 10_000,
      });
      const stampWritten = existsSync(path.join(outDir, "paperclip-runner-build-inputs.json"));
      return { result, stampWritten };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const ok = runVerifyFixture();
  expect(ok.result.status, ok.result.stderr).toBe(0);
  expect(ok.stampWritten).toBe(true);

  const dangling = runVerifyFixture({ danglingLink: true });
  expect(dangling.result.status).not.toBe(0);
  expect(dangling.result.stderr).toContain("ERROR: dangling links");
  expect(dangling.stampWritten).toBe(false);

  const noLoader = runVerifyFixture({ missingLoader: true });
  expect(noLoader.result.status).not.toBe(0);
  expect(noLoader.result.stderr).toContain("Managed plugin runtime loader is missing");
  expect(noLoader.stampWritten).toBe(false);

  const badCli = runVerifyFixture({ cliExitCode: 7 });
  expect(badCli.result.status).toBe(7);
  expect(badCli.stampWritten).toBe(false);
});

it("avoids RUN and non-linked COPY after entrypoint setup in production so cached multi-GB layers stay lazy", () => {
  const production = stageBody("production");
  const entrypoint = production.indexOf("RUN chmod +x /usr/local/bin/docker-entrypoint.sh");
  expect(entrypoint).toBeGreaterThanOrEqual(0);
  const afterEntrypoint = production.slice(production.indexOf("\n", entrypoint) + 1);
  expect(instructions(afterEntrypoint, "RUN")).toEqual([]);
  const postCopies = instructions(afterEntrypoint, "COPY");
  expect(postCopies.length).toBeGreaterThan(0);
  for (const copy of postCopies) {
    expect(copy, `post-entrypoint copy must use --link: ${copy}`).toContain("--link");
  }
});

it("verifies provider-pack access in runner-provider-pack and copies all four pack layers with --link before /app", () => {
  const pack = stageBody("runner-provider-pack");
  const copy = pack.indexOf("cp -a /runner-artifacts/provider-pack/. /provider-pack/");
  const readabilityCheck = pack.indexOf("gosu 65534:65534");
  const split = pack.indexOf("mv \"$1\" \"/provider-pack-large/$1\"");
  const timestamps = pack.indexOf("find /provider-pack-large -exec touch -h -d @0 {} +");
  expect(copy).toBeGreaterThanOrEqual(0);
  expect(readabilityCheck).toBeGreaterThan(copy);
  expect(split).toBeGreaterThan(readabilityCheck);
  expect(timestamps).toBeGreaterThan(split);
  expect(pack.match(/^RUN /gm)).toHaveLength(1);

  const production = stageBody("production");
  const large = production.search(
    /^COPY --link --chown=0:0 --from=runner-provider-pack \/provider-pack-large\/ \/opt\/paperclip-runner\/provider-pack\/$/m,
  );
  const stableArchives = production.search(
    /^COPY --link --chown=0:0 --from=runner-provider-pack \/provider-pack-archives-stable\/ \/opt\/paperclip-runner\/$/m,
  );
  const rest = production.search(
    /^COPY --link --chown=0:0 --from=runner-provider-pack \/provider-pack \/opt\/paperclip-runner\/provider-pack$/m,
  );
  const transport = production.search(
    /^COPY --link --chown=0:0 --from=runner-provider-pack \/provider-pack-transport\/ \/opt\/paperclip-runner\/$/m,
  );
  const app = production.indexOf("--from=build /app /app");
  expect(large, "large files need --link so the layer does not depend on the app layer").toBeGreaterThanOrEqual(0);
  expect(stableArchives).toBeGreaterThan(large);
  expect(rest).toBeGreaterThan(stableArchives);
  expect(transport).toBeGreaterThan(rest);
  expect(app, "the per-commit /app copy must come after all runner-provider-pack layers").toBeGreaterThan(transport);
});

it("prunes non-runtime sources, test suites, and schema snapshots from /app in build", () => {
  const build = stageBody("build");
  const prune = instructions(build, "RUN").find((line) => line.startsWith("RUN rm -rf tests doc docs maps packages/paperclip-runner/runner"));
  expect(prune).toBeDefined();
  for (const dropped of [
    "ui/src",
    "ui/storybook",
    "ui/public",
    "screenshots",
    "packages/db/src/migrations/meta/*_snapshot.json",
    "-name __tests__",
    "*.test.ts",
    "*.tsbuildinfo",
    "find /app/server/provider-assets -exec touch -h -d @0 {} +",
  ]) {
    expect(prune).toContain(dropped);
  }
});

function linkedCopyOwners(text: string): string[] {
  return [...text.matchAll(/^COPY\b.*$/gim)]
    .map((m) => m[0])
    .filter((line) => /\s--link\b/.test(line))
    .flatMap((line) => [...line.matchAll(/\s--chown=(\S+)/g)].map((m) => m[1]));
}

function argDefault(stageName: string, name: string): string | undefined {
  return stageBody(stageName).match(new RegExp(`^ARG ${name}=(\\S+)$`, "m"))?.[1];
}

it("finds linked copy owners regardless of flag order or instruction case", () => {
  const fixture = [
    "COPY --chown=node:node --link --from=deps /a /a",
    "COPY --link --chown=0:0 --from=pack /b /b",
    "COPY --chown=node:node --from=build /c /c",
    "copy --chown=node:node --link --from=deps /d /d",
    "CoPy --link --chown=0:0 --from=pack /e /e",
  ].join("\n");
  expect(linkedCopyOwners(fixture)).toEqual(["node:node", "0:0", "node:node", "0:0"]);
});

it("gives every linked copy numeric owner ids, because a linked layer cannot look up user names", () => {
  const owners = linkedCopyOwners(dockerfile);
  expect(owners.length).toBeGreaterThan(0);
  for (const owner of owners) {
    expect(owner, `COPY --link --chown=${owner} must use numeric ids`).toMatch(/^(\d+|\$\{USER_UID\}):(\d+|\$\{USER_GID\})$/);
  }
});

it("uses the same owner id defaults in the production stage as the base stage gives the node user", () => {
  for (const name of ["USER_UID", "USER_GID"]) {
    const base = argDefault("base", name);
    expect(base, `the base stage must declare ${name}`).toBeDefined();
    expect(argDefault("production", name), `${name} defaults must match`).toBe(base);
  }
});
