import { lstatSync, mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export function codexNpmCacheRoot(source: NodeJS.ProcessEnv): string | undefined {
  const codexHome = source.CODEX_HOME;
  if (!codexHome || !isAbsolute(codexHome)) return undefined;
  const home = resolve(codexHome);
  if (!lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const cache = join(home, "tmp", "npm-cache");
  for (const path of [join(home, "tmp"), cache]) {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats) mkdirSync(path, { mode: 0o700 });
    else if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
  }
  return cache;
}
