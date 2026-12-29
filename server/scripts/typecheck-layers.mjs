// Typechecks the server in layers so that no single tsc process holds the whole
// program in memory.
//
// tsc keeps every type it creates until it exits, so its peak grows with the
// source it checks. The server is about 1,700 source files and 500 test files,
// and one program over all of them needs more than 8 GiB at any setting. Most
// of those files are not in an import cycle, so they can be checked separately
// and read back as declarations:
//
//   below  files the largest import cycle depends on, plus unrelated files
//   cycle  the largest import cycle, reading `below` as declarations
//   above  files that depend on the cycle, reading both as declarations
//   tests  test files, reading all three as declarations
//   test-tree-N  src/__tests__, in shards, reading the source layers as declarations
//
// The layers come from the import graph on every run, so nothing has to move
// and no list can go stale. The import scan does not have to be perfect: if it
// misses an edge, a file imports one outside its layer's references and tsc
// fails with TS6307 instead of skipping the file.
//
// server/tsconfig.json stays the single program that editors and `pnpm build`
// use.
//
// Projects outside the server read the source layers as declarations through a
// `tsconfig.layers.json` that references tsconfig.declarations.json in the output
// directory. --declarations-only builds those layers and skips the test layers.
//
// Usage: node scripts/typecheck-layers.mjs [--declarations-only | --layer <name>] [--checkers <n>] [--clean]

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { runTsc, tscBudgetBytesForCheckers } from "../../scripts/run-tsc.mjs";

const IMPORT_SPECIFIER = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g;
const OUTPUT_DIRECTORY = path.join("node_modules", ".cache", "paperclip-typecheck");
// One program over this tree peaks at 3.9 GiB on one thread. Three peak at 2.5 GiB.
const TEST_TREE_SHARDS = 3;

export const isTestFile = (file) => /\.test\.tsx?$/.test(file) || file.split("/").includes("__tests__");
// tsconfig.json excludes this tree, so the test-tree layers check it.
const isTestTreeFile = (file) => file.startsWith("src/__tests__/");
// Test layers emit nothing, so other projects cannot read them as declarations.
const emitsDeclarations = (layer) => layer.name !== "tests" && !layer.testTree;

export function listSourceFiles(serverRoot) {
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(path.join(serverRoot, directory), { withFileTypes: true })) {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(relative);
      else if (/\.tsx?$/.test(entry.name)) files.push(relative);
    }
  };
  walk("src");
  return files.sort();
}

/** Resolves the relative imports of each file. `files` maps a path to its text. */
export function readImports(files) {
  const imports = new Map();
  for (const [file, text] of files) {
    const modules = new Set();
    const json = new Set();
    for (const [, specifier] of text.matchAll(IMPORT_SPECIFIER)) {
      const target = path.posix.join(path.posix.dirname(file), specifier);
      if (target.endsWith(".json")) {
        json.add(target);
        continue;
      }
      const candidates = [
        target,
        target.replace(/\.js$/, ".ts"),
        target.replace(/\.js$/, ".tsx"),
        `${target}.ts`,
        `${target}/index.ts`,
      ];
      const resolved = candidates.find((candidate) => files.has(candidate));
      if (resolved) modules.add(resolved);
    }
    imports.set(file, { modules, json });
  }
  return imports;
}

/** Tarjan's algorithm, iterative because import chains can be very deep. */
function largestCycle(graph) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  let next = 0;
  let largest = [];

  for (const root of graph.keys()) {
    if (index.has(root)) continue;
    const work = [{ node: root, edges: [...graph.get(root)], position: 0 }];
    index.set(root, next);
    low.set(root, next);
    next += 1;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      if (frame.position < frame.edges.length) {
        const edge = frame.edges[frame.position];
        frame.position += 1;
        if (!index.has(edge)) {
          index.set(edge, next);
          low.set(edge, next);
          next += 1;
          stack.push(edge);
          onStack.add(edge);
          work.push({ node: edge, edges: [...graph.get(edge)], position: 0 });
        } else if (onStack.has(edge)) {
          low.set(frame.node, Math.min(low.get(frame.node), index.get(edge)));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node), low.get(frame.node)));
      if (low.get(frame.node) === index.get(frame.node)) {
        const component = [];
        let member;
        do {
          member = stack.pop();
          onStack.delete(member);
          component.push(member);
        } while (member !== frame.node);
        if (component.length > largest.length) largest = component;
      }
    }
  }
  return largest.length > 1 ? new Set(largest) : new Set();
}

function reachableFrom(start, graph) {
  const seen = new Set(start);
  const pending = [...start];
  while (pending.length > 0) {
    for (const edge of graph.get(pending.pop()) ?? []) {
      if (!seen.has(edge)) {
        seen.add(edge);
        pending.push(edge);
      }
    }
  }
  return seen;
}

/**
 * Sorts every file into the layers, in check order. `files` maps a path to its
 * text. Declaration files are ambient, so every layer lists them.
 */
export function planLayers(files) {
  const declarations = [...files.keys()].filter((file) => file.endsWith(".d.ts"));
  const candidates = new Map([...files].filter(([file]) => !file.endsWith(".d.ts")));
  const imports = readImports(candidates);

  const graph = new Map();
  const reversed = new Map();
  for (const file of candidates.keys()) {
    if (!isTestFile(file)) {
      graph.set(file, new Set());
      reversed.set(file, new Set());
    }
  }
  for (const file of graph.keys()) {
    for (const target of imports.get(file).modules) {
      if (graph.has(target)) {
        graph.get(file).add(target);
        reversed.get(target).add(file);
      }
    }
  }

  const cycle = largestCycle(graph);
  const dependents = reachableFrom(cycle, reversed);
  const above = [...dependents].filter((file) => !cycle.has(file));
  const below = [...graph.keys()].filter((file) => !dependents.has(file));
  const tests = [...candidates.keys()].filter((file) => isTestFile(file) && !isTestTreeFile(file));
  // A hash keeps each file in its shard when other files are added or removed.
  const testTree = Array.from({ length: TEST_TREE_SHARDS }, () => []);
  for (const file of candidates.keys()) {
    if (isTestTreeFile(file)) testTree[crc32(file) % TEST_TREE_SHARDS].push(file);
  }

  const layer = (name, members, references) => {
    const sorted = [...members].sort();
    const json = new Set(sorted.flatMap((file) => [...imports.get(file).json]));
    return { name, sourceFiles: sorted, files: [...sorted, ...[...json].sort(), ...declarations], references };
  };
  return [
    layer("below", below, []),
    layer("cycle", cycle, ["below"]),
    layer("above", above, ["below", "cycle"]),
    layer("tests", tests, ["below", "cycle", "above"]),
    ...testTree.map((shard, index) => ({
      ...layer(`test-tree-${index}`, shard, ["below", "cycle", "above"]),
      testTree: true,
    })),
  ].filter((candidate) => candidate.sourceFiles.length > 0);
}

/** Builds the tsconfig for one layer. Paths are relative to the output directory. */
export function layerConfig(layer, { emptyLayers = new Set() } = {}) {
  const fromOutput = (file) => path.posix.join("../../..", file);
  const references = layer.references
    .filter((name) => !emptyLayers.has(name))
    .map((name) => ({ path: `./tsconfig.${name}.json` }));
  // Editors read the same options from this file.
  if (layer.testTree) {
    return {
      extends: fromOutput("src/__tests__/tsconfig.json"),
      compilerOptions: {
        incremental: true,
        tsBuildInfoFile: `./${layer.name}.tsbuildinfo`,
      },
      files: layer.files.map(fromOutput),
      include: [],
      references,
    };
  }
  const output =
    layer.name === "tests"
      ? {
          composite: false,
          incremental: true,
          tsBuildInfoFile: `./${layer.name}.tsbuildinfo`,
          declaration: false,
          declarationMap: false,
          sourceMap: false,
          noEmit: true,
        }
      : {
          composite: true,
          declaration: true,
          declarationMap: false,
          sourceMap: false,
          emitDeclarationOnly: true,
          outDir: "./dts",
          tsBuildInfoFile: `./${layer.name}.tsbuildinfo`,
        };
  return {
    extends: fromOutput("tsconfig.json"),
    compilerOptions: { ...output, rootDir: fromOutput("src") },
    files: layer.files.map(fromOutput),
    include: [],
    references,
  };
}

/** Builds the config other projects reference to read the source layers as declarations. */
export function declarationsConfig(layers) {
  return {
    compilerOptions: { composite: true },
    files: [],
    references: layers
      .filter(emitsDeclarations)
      .map((layer) => ({ path: `./tsconfig.${layer.name}.json` })),
  };
}

function planServerLayers(serverRoot) {
  const sourceFiles = listSourceFiles(serverRoot);
  return planLayers(new Map(sourceFiles.map((file) => [file, readFileSync(path.join(serverRoot, file), "utf8")])));
}

export function listLayers(serverRoot) {
  return planServerLayers(serverRoot).map((layer) => ({ name: layer.name, emitsDeclarations: emitsDeclarations(layer) }));
}

function checkerTscArgs(checkers) {
  return Number.isInteger(checkers) && checkers >= 1 ? ["--checkers", String(checkers)] : [];
}

function capBytesFor(checkers, maxRssBytes) {
  if (Number.isInteger(maxRssBytes) && maxRssBytes > 0) return maxRssBytes;
  const effectiveCheckers = Number.isInteger(checkers) && checkers >= 1 ? checkers : 1;
  return tscBudgetBytesForCheckers(effectiveCheckers);
}

function checkOneLayer({ serverRoot, name, checkers, maxRssBytes, run, log, logError, env }) {
  const config = path.join(OUTPUT_DIRECTORY, `tsconfig.${name}.json`);
  if (!existsSync(path.join(serverRoot, config))) {
    logError(`typecheck:layers: ${config} does not exist. Run typecheck-layers.mjs --declarations-only first.`);
    return 2;
  }
  log(`typecheck:layers: ${name}`);
  const { status, signal } = run(["-p", config, ...checkerTscArgs(checkers)], {
    cwd: serverRoot,
    env,
    maxRssBytes: capBytesFor(checkers, maxRssBytes),
  });
  if (signal) {
    logError(`typecheck:layers: ${name}: compiler terminated by ${signal} (tsc -p ${config}, cwd: ${serverRoot})`);
    return status || 1;
  }
  return status;
}

function writeIfChanged(filePath, content) {
  try {
    if (existsSync(filePath) && readFileSync(filePath, "utf8") === content) return false;
  } catch {}
  writeFileSync(filePath, content);
  return true;
}

function sourceToDtsRelative(sourceFile) {
  return sourceFile.replace(/^src\//, "").replace(/\.tsx?$/, ".d.ts");
}

function pruneStaleDeclarations(dtsRoot, expectedDts) {
  if (!existsSync(dtsRoot)) return;
  const walk = (directory, relativePrefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      const relative = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(fullPath, relative);
        try {
          if (readdirSync(fullPath).length === 0) rmSync(fullPath, { recursive: true, force: true });
        } catch {}
      } else if (!expectedDts.has(relative)) {
        rmSync(fullPath, { force: true });
      }
    }
  };
  walk(dtsRoot, "");
}

function declarationInputs(serverRoot, layers) {
  const hash = createHash("sha256");
  const inputs = (layers[0]?.files ?? []).filter((file) => file.endsWith(".d.ts"));
  for (const directory of ["../packages/db", "../packages/shared"]) {
    const root = path.resolve(serverRoot, directory);
    if (!existsSync(path.join(root, "src"))) continue;
    for (const file of listSourceFiles(root)) {
      if (!isTestFile(file)) inputs.push(`${directory}/${file}`);
    }
  }
  for (const file of inputs) {
    hash.update(file).update("\0").update(readFileSync(path.resolve(serverRoot, file))).update("\0");
  }
  return hash.digest("hex");
}

function syncOutputDirectory({ serverRoot, outputRoot, layers, emptyLayers, clean }) {
  const inputsPath = path.join(outputRoot, "declaration-inputs.sha256");
  const inputs = declarationInputs(serverRoot, layers);
  const layerMapPath = path.join(outputRoot, "layer-map.json");
  const dtsRoot = path.join(outputRoot, "dts");
  let previousLayerMap = null;

  if (clean || !existsSync(inputsPath) || readFileSync(inputsPath, "utf8") !== inputs) {
    rmSync(outputRoot, { recursive: true, force: true });
  } else if (existsSync(outputRoot)) {
    try {
      previousLayerMap = JSON.parse(readFileSync(layerMapPath, "utf8"));
      if (!previousLayerMap || typeof previousLayerMap !== "object" || Array.isArray(previousLayerMap)) {
        previousLayerMap = null;
      }
    } catch {
      previousLayerMap = null;
    }
    // Untracked/corrupt cache without a valid layer map starts clean to prevent stale .d.ts reuse.
    if (previousLayerMap === null && existsSync(dtsRoot)) {
      rmSync(outputRoot, { recursive: true, force: true });
    }
  }

  mkdirSync(outputRoot, { recursive: true });

  const currentLayerMap = {};
  const expectedDts = new Set();
  for (const layer of layers) {
    if (!emitsDeclarations(layer)) continue;
    for (const sourceFile of layer.sourceFiles) {
      currentLayerMap[sourceFile] = layer.name;
      expectedDts.add(sourceToDtsRelative(sourceFile));
    }
  }

  // Invalidate any layer whose file ownership shifted, and remove stale .d.ts files for deleted/moved sources.
  if (previousLayerMap) {
    const invalidatedLayers = new Set();
    for (const [sourceFile, prevLayer] of Object.entries(previousLayerMap)) {
      const nextLayer = currentLayerMap[sourceFile];
      if (nextLayer !== prevLayer) {
        rmSync(path.join(dtsRoot, sourceToDtsRelative(sourceFile)), { force: true });
        invalidatedLayers.add(prevLayer);
        if (nextLayer) invalidatedLayers.add(nextLayer);
      }
    }
    for (const layerName of invalidatedLayers) {
      rmSync(path.join(outputRoot, `${layerName}.tsbuildinfo`), { force: true });
    }
  }
  pruneStaleDeclarations(dtsRoot, expectedDts);

  // Remove stale configs/tsbuildinfo for layers that no longer exist.
  const planned = new Set(layers.map((layer) => layer.name));
  for (const entry of readdirSync(outputRoot, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const configMatch = entry.name.match(/^tsconfig\.(.+)\.json$/);
    if (configMatch && configMatch[1] !== "declarations" && !planned.has(configMatch[1])) {
      rmSync(path.join(outputRoot, entry.name), { force: true });
      continue;
    }
    const buildInfoMatch = entry.name.match(/^(.+)\.tsbuildinfo$/);
    if (buildInfoMatch && !planned.has(buildInfoMatch[1])) {
      rmSync(path.join(outputRoot, entry.name), { force: true });
    }
  }

  // Without this, the path under node_modules would make the declarations CommonJS.
  writeIfChanged(path.join(outputRoot, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  for (const layer of layers) {
    writeIfChanged(
      path.join(outputRoot, `tsconfig.${layer.name}.json`),
      `${JSON.stringify(layerConfig(layer, { emptyLayers }), null, 2)}\n`,
    );
  }
  writeIfChanged(
    path.join(outputRoot, "tsconfig.declarations.json"),
    `${JSON.stringify(declarationsConfig(layers), null, 2)}\n`,
  );
  writeIfChanged(layerMapPath, `${JSON.stringify(currentLayerMap, null, 2)}\n`);
  writeIfChanged(inputsPath, inputs);
}

export function typecheckLayers({
  serverRoot,
  declarationsOnly = false,
  layer: only,
  checkers,
  maxRssBytes,
  clean = false,
  run = runTsc,
  env,
  log = console.log,
  logError = console.error,
}) {
  if (only) return checkOneLayer({ serverRoot, name: only, checkers, maxRssBytes, run, log, logError, env });
  const layers = planServerLayers(serverRoot);
  const planned = new Set(layers.map((layer) => layer.name));
  const emptyLayers = new Set(["below", "cycle", "above", "tests"].filter((name) => !planned.has(name)));

  const outputRoot = path.join(serverRoot, OUTPUT_DIRECTORY);
  syncOutputDirectory({ serverRoot, outputRoot, layers, emptyLayers, clean });

  const extraArgs = [...checkerTscArgs(checkers)];
  const capBytes = capBytesFor(checkers, maxRssBytes);
  let exitCode = 0;
  for (const layer of layers) {
    if (declarationsOnly && !emitsDeclarations(layer)) continue;
    log(`typecheck:layers: ${layer.name} (${layer.sourceFiles.length} files)`);
    const config = path.join(OUTPUT_DIRECTORY, `tsconfig.${layer.name}.json`);
    const { status, signal } = run(["-p", config, ...extraArgs], { cwd: serverRoot, env, maxRssBytes: capBytes });
    // A killed process leaves no declarations, so later layers would only add noise.
    if (signal) {
      logError(`typecheck:layers: ${layer.name}: compiler terminated by ${signal} (tsc -p ${config}, cwd: ${serverRoot})`);
      return status || 1;
    }
    // Later layers still run after type errors. Each file is checked in one
    // layer, so this reports everything a single tsc run would.
    if (status !== 0) exitCode = status;
  }
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let declarationsOnly = false;
  let clean = false;
  let layer;
  let checkers;
  let maxRssBytes;
  let valid = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--declarations-only") {
      declarationsOnly = true;
    } else if (arg === "--clean") {
      clean = true;
    } else if (arg === "--layer") {
      layer = args[++i];
      if (!layer || layer.startsWith("--")) valid = false;
    } else if (arg === "--checkers") {
      checkers = Number(args[++i]);
      if (!Number.isInteger(checkers) || checkers < 1) valid = false;
    } else if (arg === "--max-rss-bytes") {
      maxRssBytes = Number(args[++i]);
      if (!Number.isInteger(maxRssBytes) || maxRssBytes < 1) valid = false;
    } else {
      valid = false;
    }
  }
  if (declarationsOnly && layer) valid = false;
  if (!valid) {
    console.error(
      "Usage: node scripts/typecheck-layers.mjs [--declarations-only | --layer <name>] [--checkers <n>] [--max-rss-bytes <n>] [--clean]",
    );
    process.exitCode = 2;
  } else {
    const effectiveCheckers = Number.isInteger(checkers) && checkers >= 1 ? checkers : 1;
    process.exitCode = typecheckLayers({
      serverRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      declarationsOnly,
      layer,
      checkers: effectiveCheckers,
      maxRssBytes,
      clean,
    });
  }
}
