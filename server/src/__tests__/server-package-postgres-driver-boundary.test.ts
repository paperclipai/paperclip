import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `@paperclipai/server` does not declare `postgres`, and its `drizzle-orm`
 * range can resolve to a different copy than the one `@paperclipai/db` pins
 * next to `postgres`. A published install hoists that other copy without
 * `postgres` beside it, so any server module that loads the postgres.js
 * driver binding fails at startup with
 * `Cannot find package 'postgres' imported from .../drizzle-orm/postgres-js/driver.js`.
 *
 * Driver bindings therefore stay in `@paperclipai/db`, which owns the
 * database clients and pins `drizzle-orm` together with `postgres`.
 */

const serverRoot = fileURLToPath(new URL("../..", import.meta.url));
const sourceRoot = path.join(serverRoot, "src");
const DRIVER_SPECIFIERS = ["drizzle-orm/postgres-js", "postgres"] as const;

function listProductionSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      if (entry === "__tests__" || entry === "__fixtures__" || entry === "node_modules") continue;
      files.push(...listProductionSources(fullPath));
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry) && !/\.(test|spec)\.[a-z]+$/.test(entry)) {
      files.push(fullPath);
    }
  }
  return files;
}

function runtimeImportsOf(source: string): string[] {
  const specifiers: string[] = [];
  const pattern = /^\s*(?:import|export)\s+(?!type\s)(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gm;
  for (const match of source.matchAll(pattern)) {
    specifiers.push(match[1] ?? match[2]);
  }
  return specifiers;
}

describe("server package postgres driver boundary", () => {
  const packageJson = JSON.parse(readFileSync(path.join(serverRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };

  it("does not load the postgres.js driver binding outside @paperclipai/db", () => {
    expect(packageJson.dependencies?.postgres).toBeUndefined();

    const offenders = listProductionSources(sourceRoot).flatMap((file) =>
      runtimeImportsOf(readFileSync(file, "utf8"))
        .filter((specifier) => (DRIVER_SPECIFIERS as readonly string[]).includes(specifier))
        .map((specifier) => `${path.relative(serverRoot, file)} imports ${specifier}`),
    );

    expect(offenders).toEqual([]);
  });
});
