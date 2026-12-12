import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readPackageJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function resolveWorkspacePackages() {
  const dirs = [
    join(root, "packages"),
    join(root, "packages/adapters"),
    join(root, "packages/plugins"),
  ];
  const list = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const pkgPath = join(dir, ent.name, "package.json");
      if (existsSync(pkgPath)) list.push(readPackageJson(pkgPath).name);
    }
  }
  return new Set(list.filter(Boolean));
}

export function cliBundledNpmDependencies() {
  const workspacePackages = resolveWorkspacePackages();
  const cliPkg = readPackageJson(join(root, "cli/package.json"));
  const serverPkg = readPackageJson(join(root, "server/package.json"));

  const all = {
    ...cliPkg.dependencies,
    ...serverPkg.dependencies,
  };

  return Object.keys(all).filter((name) => !workspacePackages.has(name)).sort();
}
