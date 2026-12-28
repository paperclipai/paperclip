import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const serverRoot = fileURLToPath(new URL("../", import.meta.url));

function compilerInputs(args) {
  const result = spawnSync(process.execPath, ["../scripts/run-tsc.mjs", ...args, "--listFilesOnly"], {
    cwd: serverRoot,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr || result.stdout).toBe(0);
  return result.stdout.split(/\r?\n/).filter((file) => file.startsWith(path.join(serverRoot, "src", path.sep)));
}

it("omits co-located tests from the build while retaining source typecheck coverage", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const command = scripts.build.split("&&").map((part) => part.trim())
    .find((part) => part.startsWith("node ../scripts/run-tsc.mjs"));
  expect(command).toBeDefined();
  const production = compilerInputs(command.split(/\s+/).slice(2));
  const source = compilerInputs(["-p", "tsconfig.json"]);
  const sourceRoot = path.join(serverRoot, "src");
  const isTest = (file) => /\.test\.tsx?$/.test(file);
  const isTestTree = (file) => path.relative(sourceRoot, file).split(path.sep).includes("__tests__");
  const rootTestTree = path.join(sourceRoot, "__tests__", path.sep);
  const nestedHelpers = source.filter((file) => isTestTree(file) && !file.startsWith(rootTestTree) && !isTest(file));

  expect(source.filter(isTest).length).toBeGreaterThan(0);
  expect(nestedHelpers.length).toBeGreaterThan(0);
  expect(production.filter((file) => isTest(file) || isTestTree(file))).toEqual([]);
  const productionFiles = new Set(production);
  expect(source.filter((file) => !isTest(file) && !isTestTree(file) && !productionFiles.has(file))).toEqual([]);
}, 60_000);
