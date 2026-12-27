import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

it("a snapshot thread loads only what it needs, because each restore starts several of them", () => {
  const folder = path.resolve(import.meta.dirname);
  const files = [path.join(folder, "workspace-snapshot-thread-worker.ts")];
  const packages = new Set<string>();
  for (const file of files) {
    for (const [, types, name] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(type\s)?[^"';]*?from\s+"([^"]+)"/gm)) {
      if (types) continue;
      if (!name!.startsWith(".")) packages.add(name!);
      else {
        const next = path.resolve(path.dirname(file), name!.replace(/\.js$/, ".ts"));
        if (!files.includes(next)) files.push(next);
      }
    }
  }
  expect([...packages].filter((name) => !name.startsWith("node:"))).toEqual([]);
  expect(files.map((file) => path.basename(file))).not.toContain("server-utils.ts");
  expect(files.length).toBeLessThan(20);
});
