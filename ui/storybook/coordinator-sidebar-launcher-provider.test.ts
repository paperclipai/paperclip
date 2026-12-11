import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const storybookDir = fileURLToPath(new URL(".", import.meta.url));

function storybookSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : storybookSources(full);
    return /\.tsx$/.test(entry.name) ? [full] : [];
  });
}

test("every Storybook mount of CoordinatorSidebar supplies the plugin launcher provider", () => {
  const mounts = storybookSources(storybookDir).flatMap((file) => {
    const source = readFileSync(file, "utf8");
    return [...source.matchAll(/<CoordinatorSidebar\b[^>]*\/>/g)].map((match) => ({
      file: path.relative(storybookDir, file),
      wrapped: source.slice(Math.max(0, match.index - "<PluginLauncherProvider>".length), match.index) === "<PluginLauncherProvider>",
    }));
  });
  expect(mounts.length).toBeGreaterThan(0);
  expect(mounts.filter((mount) => !mount.wrapped)).toEqual([]);
});
