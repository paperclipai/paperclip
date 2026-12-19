import { readFileSync } from "node:fs";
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

it("copies installed dependencies as their own linked layer, before the per-commit app files", () => {
  const production = stageBody("production");
  const copies = instructions(production, "COPY");
  const dependencies = copies.findIndex((line) =>
    line.includes("--link") && line.includes("--from=prod-deps") && / \/app\/node_modules \/app\/node_modules$/.test(line));
  const app = copies.findIndex((line) => line.includes("--from=build") && / \/app \/app$/.test(line));
  expect(dependencies, "the root node_modules must come from the prod-deps stage with --link").toBeGreaterThanOrEqual(0);
  expect(app, "the app copy must come after the dependency layer").toBeGreaterThan(dependencies);
  // A copy of all of /app from the build stage would put the build stage's
  // full install back into the image, in the per-commit layer.
  expect(copies[app]).toContain("--exclude=node_modules");
  // Per-package node_modules from the build stage link to dev-only packages
  // that the production install leaves out; they come from prod-deps instead.
  expect(copies[app]).toContain("--exclude=**/node_modules");
  const packageModules = copies.findIndex((line) => line.includes("--from=prod-deps") && line.includes("/package-modules/"));
  expect(packageModules, "per-package node_modules must come from prod-deps").toBeGreaterThan(app);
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
  const check = instructions(appVerify, "RUN").find((line) => line.includes("resolveBundledPluginRuntimeLoader"));
  expect(check, "the production-app-verify stage must resolve the managed plugin loader").toBeTruthy();
  const app = appVerify.indexOf("--from=build /app /app");
  expect(appVerify.indexOf("resolveBundledPluginRuntimeLoader")).toBeGreaterThan(app);
  expect(copiesFrom(stageBody("production"), "production-app-verify").length).toBeGreaterThan(0);
});

it("avoids RUN and non-linked COPY after the provider-pack check in production so cached base layers stay lazy", () => {
  const production = stageBody("production");
  const readabilityCheck = production.indexOf("gosu 65534:65534");
  expect(readabilityCheck).toBeGreaterThanOrEqual(0);
  const afterProviderPack = production.slice(production.indexOf("\n", readabilityCheck) + 1);
  expect(instructions(afterProviderPack, "RUN")).toEqual([]);
  const postCopies = instructions(afterProviderPack, "COPY");
  expect(postCopies.length).toBeGreaterThan(0);
  for (const copy of postCopies) {
    expect(copy, `post-provider-pack copy must use --link: ${copy}`).toContain("--link");
  }
});

it("copies the large provider-pack files as a linked layer with fixed timestamps", () => {
  const pack = stageBody("runner-provider-pack");
  const copy = pack.indexOf("cp -a /runner-artifacts/provider-pack/. /provider-pack/");
  const split = pack.indexOf("mv \"$1\" \"/provider-pack-large/$1\"");
  const timestamps = pack.indexOf("find /provider-pack-large -exec touch -h -d @0 {} +");
  expect(copy).toBeGreaterThanOrEqual(0);
  expect(split).toBeGreaterThan(copy);
  expect(timestamps).toBeGreaterThan(split);
  expect(pack.match(/^RUN /gm)).toHaveLength(1);

  const production = stageBody("production");
  const large = production.search(
    /^COPY --link --chown=0:0 --from=runner-provider-pack \/provider-pack-large\/ \/opt\/paperclip-runner\/provider-pack\/$/m,
  );
  const rest = production.search(
    /^COPY --chown=0:0 --from=runner-provider-pack \/provider-pack \/opt\/paperclip-runner\/provider-pack$/m,
  );
  const transport = production.search(
    /^COPY --chown=0:0 --from=runner-provider-pack \/provider-pack-transport\/ \/opt\/paperclip-runner\/$/m,
  );
  const readabilityCheck = production.indexOf("gosu 65534:65534");
  const app = production.indexOf("--from=build /app /app");
  expect(large, "large files need --link so the layer does not depend on the app layer").toBeGreaterThanOrEqual(0);
  expect(rest).toBeGreaterThan(large);
  expect(transport).toBeGreaterThan(rest);
  expect(readabilityCheck).toBeGreaterThan(transport);
  // All provider-pack layers and their readability check must sit BEFORE the
  // per-commit /app copy so overlay2 `docker pull` (CI PID 1 probe and deploys)
  // reuses the ~2.08 GB of unchanged layers instead of breaking chainID at /app.
  expect(app, "the per-commit /app copy must come after all runner-provider-pack layers and checks").toBeGreaterThan(readabilityCheck);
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
