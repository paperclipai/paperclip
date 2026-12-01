import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

// Run against the workspace lockfile after resolving the Runner's DSH dependencies.
const lock = parse(readFileSync(process.argv[2] ?? "pnpm-lock.yaml", "utf8"));
const dependencies = lock.importers["packages/paperclip-runner"].dependencies;
const roots = Object.entries(dependencies)
  .filter(([name]) => name.startsWith("@deepseek-ai/"))
  .map(([name, { version }]) => [name, version])
  .sort();
if (!roots.some(([name]) => name === "@deepseek-ai/dsh")) {
  throw new Error("Resolve the Runner's DSH dependencies before hashing its release closure");
}

const artifacts = new Map();
function visit(name, version) {
  const key = Object.hasOwn(lock.snapshots, `${name}@${version}`) ? `${name}@${version}` : version;
  if (artifacts.has(key)) return;
  const snapshot = lock.snapshots[key];
  const integrity = lock.packages[key.split("(")[0]]?.resolution?.integrity;
  if (!snapshot || !integrity) throw new Error(`Missing npm integrity for ${key}`);
  const required = Object.entries(snapshot.dependencies ?? {}).sort();
  const optional = Object.entries(snapshot.optionalDependencies ?? {}).sort();
  artifacts.set(key, [integrity, required, optional]);
  for (const [dependency, reference] of [...required, ...optional]) visit(dependency, reference);
}

for (const [name, version] of roots) visit(name, version);
const closure = JSON.stringify([roots, [...artifacts].sort()]);
process.stdout.write(`${createHash("sha256").update(closure).digest("hex")}\n`);
