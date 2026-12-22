import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));

// Every tracked pnpm workspace: the root plus nested ones such as the Daytona
// plugin and scripts/typecheck-sandbox-providers.
const workspaceDirs = execFileSync("git", ["ls-files", "pnpm-workspace.yaml", "*/pnpm-workspace.yaml"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean)
  .map((file) => path.dirname(file));

function overridesOf(dir) {
  const manifestPath = path.join(root, dir, "package.json");
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
  const workspace = parse(readFileSync(path.join(root, dir, "pnpm-workspace.yaml"), "utf8"));
  return { fromManifest: manifest.pnpm?.overrides ?? {}, fromWorkspace: workspace?.overrides ?? {} };
}

test("the root workspace declares overrides", () => {
  assert.ok(workspaceDirs.includes("."), "expected the root pnpm-workspace.yaml");
  assert.ok(Object.keys(overridesOf(".").fromWorkspace).length > 0, "pnpm-workspace.yaml must declare overrides");
});

// pnpm 10 reads overrides from pnpm-workspace.yaml; pnpm 9 (the CI version)
// reads package.json#pnpm.overrides. A one-sided edit would silently drop a
// floor, so each workspace must keep the two lists equal.
for (const dir of workspaceDirs) {
  test(`${dir}: package.json pnpm.overrides matches pnpm-workspace.yaml overrides`, () => {
    const { fromManifest, fromWorkspace } = overridesOf(dir);
    assert.deepEqual(fromManifest, fromWorkspace);
  });
}
