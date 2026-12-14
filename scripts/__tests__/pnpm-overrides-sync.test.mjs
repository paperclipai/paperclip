import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../", import.meta.url);

// pnpm reads overrides from pnpm-workspace.yaml; package.json#pnpm.overrides
// keeps the same list for tools that still read it. They must not drift.
test("package.json pnpm.overrides matches pnpm-workspace.yaml overrides", () => {
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const workspace = parse(readFileSync(new URL("pnpm-workspace.yaml", root), "utf8"));
  const fromManifest = manifest.pnpm?.overrides ?? {};
  const fromWorkspace = workspace?.overrides ?? {};
  assert.ok(Object.keys(fromWorkspace).length > 0, "pnpm-workspace.yaml must declare overrides");
  assert.deepEqual(fromManifest, fromWorkspace);
});
