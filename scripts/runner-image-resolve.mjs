#!/usr/bin/env node
// Which Runner an image build uses: the published Runner image of this tree's
// inputs (ghcr.io/paperclipai/paperclip-runner), or the Runner the build makes
// itself, inline. See doc/runner-image-contract.md.
//
//   inputs --dir <directory>   materializes the Runner build context of the
//            checkout in Node (honoring .dockerignore), checks its lockfile
//            and, when that is current, computes the inputs digest directly
//            without booting Docker Buildx. Needs pnpm, reads no credential.
//            Run it on the committed files, before any lockfile refresh. The
//            directory must be new or empty
//   resolve --dir <directory>  looks up `inputs-<digest>` for the result of
//            `inputs` and reports `published`, with both variants pinned by
//            index digest, or `inline`. Runs no build
//
// Every answer short of a complete publication of exactly these inputs is
// `inline`: a refused, failed or unreachable lookup included. Registry
// credentials are those of runner-image-publish.mjs.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  computeRunnerImageIdentity,
  RUNNER_IMAGE_CONTEXT_INPUTS,
  RUNNER_IMAGE_DOCKERFILE,
  RUNNER_IMAGE_NAME,
  RUNNER_IMAGE_PLATFORMS,
} from "./runner-image-identity.mjs";
import { createActionsReader } from "./github-actions-reader.mjs";
import {
  environmentCredentials, readRunnerImageManifest, runnerImageTags, runnerLockState, runnerPublicationState,
} from "./runner-image-publish.mjs";

export const RUNNER_IMAGE_LABEL = "io.paperclip.runner.image";
export const RUNNER_INPUTS_DIGEST_LABEL = "io.paperclip.runner.inputs-digest";
export const RUNNER_EXPECT_INPUTS_DIGEST_ARGUMENT = "PAPERCLIP_RUNNER_EXPECT_INPUTS_DIGEST";
export const RUNNER_IMAGE_WAIT_MINUTES = 40;
export const RUNNER_IMAGE_WAIT = Object.freeze({
  limitMs: RUNNER_IMAGE_WAIT_MINUTES * 60_000, listingMs: 2 * 60_000, pollMs: 30_000, failures: 3,
});
export const RUNNER_IMAGE_WORKFLOW_PATH = ".github/workflows/runner-image.yml";
const REPOSITORY = "paperclipai/paperclip";
const REPOSITORY_ID = 1170821064;
const WAITS_FOR = Object.freeze(["absent", "incomplete"]);
const INPUTS_FILE = "runner-image-inputs.json";
const HEX_64 = /^[0-9a-f]{64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REVISION = /^[0-9a-f]{40}$/;
const EXPECTS_INPUTS_DIGEST = new RegExp(`^ARG ${RUNNER_EXPECT_INPUTS_DIGEST_ARGUMENT}(?:=.*)?$`, "m");
const message = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Compile one cleaned `.dockerignore` pattern (anchored at context root, POSIX
 * `/`-separated) into a RegExp matching BuildKit / `moby/patternmatcher` rules.
 * @param {string} pattern
 * @returns {RegExp}
 */
export function compileDockerignoreGlob(pattern) {
  let source = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (i + 1 < pattern.length) {
        i += 1;
        source += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      } else {
        source += "\\\\";
      }
    } else if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          source += "(?:.+/)?";
          i += 2;
        } else if (i > 0 && pattern[i - 1] === "/" && i + 2 === pattern.length) {
          // Trailing `/**` in moby/patternmatcher matches the directory itself and all descendants.
          source = `${source.slice(0, -1)}(?:/.*)?`;
          i += 1;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch === "[") {
      let end = i + 1;
      if (end < pattern.length && (pattern[end] === "!" || pattern[end] === "^")) end += 1;
      if (end < pattern.length && pattern[end] === "]") end += 1;
      while (end < pattern.length && pattern[end] !== "]") {
        if (pattern[end] === "\\" && end + 1 < pattern.length) end += 2;
        else end += 1;
      }
      if (end >= pattern.length) {
        source += "\\[";
      } else {
        const rawClass = pattern.slice(i + 1, end);
        if (rawClass.startsWith("!") || rawClass.startsWith("^")) {
          source += `[^/${rawClass.slice(1)}]`;
        } else {
          source += `(?!/)[${rawClass}]`;
        }
        i = end;
      }
    } else if ("+()^$.{}|]".includes(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  source += "$";
  return new RegExp(source);
}

/**
 * Parse `.dockerignore` text into ordered BuildKit ignore/negation rules.
 * @param {string} text
 */
export function parseDockerignoreRules(text) {
  const rules = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.startsWith("#")) continue;
    let line = rawLine.trim();
    if (!line) continue;
    let exclusion = false;
    if (line.startsWith("!")) {
      exclusion = true;
      line = line.slice(1).trim();
    }
    const normalized = path.posix.normalize(line.replace(/^\/+/, "")).replace(/\/+$/, "");
    if (!normalized || normalized === ".") continue;
    const segments = normalized.split("/");
    rules.push({
      exclusion,
      pattern: normalized,
      regex: compileDockerignoreGlob(normalized),
      segments,
      segmentRegexes: segments.map((segment) => (segment.includes("**") ? null : compileDockerignoreGlob(segment))),
    });
  }
  return rules;
}

/**
 * Materialize the `runner-artifacts-context` stage (`RUNNER_IMAGE_CONTEXT_INPUTS`
 * filtered by `.dockerignore`) directly in Node without starting Docker Buildx.
 * @param {{ repoRoot: string, destination: string }} input
 * @returns {string}
 */
export function materializeRunnerBuildContext({ repoRoot, destination }) {
  mkdirSync(destination, { recursive: true });
  const dockerignorePath = path.join(repoRoot, ".dockerignore");
  const rules = existsSync(dockerignorePath) ? parseDockerignoreRules(readFileSync(dockerignorePath, "utf8")) : [];

  const canNegationMatchDescendant = (dirPath) => {
    const dirSegments = dirPath.split("/");
    return rules.some((rule) => {
      if (!rule.exclusion) return false;
      const wildcardIdx = rule.segmentRegexes.indexOf(null);
      if (wildcardIdx >= 0) {
        const prefixLen = Math.min(dirSegments.length, wildcardIdx);
        for (let i = 0; i < prefixLen; i += 1) {
          if (!rule.segmentRegexes[i].test(dirSegments[i])) return false;
        }
        return true;
      }
      if (rule.segments.length <= dirSegments.length) return false;
      for (let i = 0; i < dirSegments.length; i += 1) {
        if (!rule.segmentRegexes[i].test(dirSegments[i])) return false;
      }
      return true;
    });
  };

  const evaluateStep = (relPath, parentMatches) => {
    const matchInfo = new Array(rules.length);
    let excluded = false;
    for (let i = 0; i < rules.length; i += 1) {
      const match = (parentMatches ? parentMatches[i] : false) || rules[i].regex.test(relPath);
      matchInfo[i] = match;
      if (match) excluded = !rules[i].exclusion;
    }
    return { excluded, matchInfo };
  };

  const evaluateWithAncestors = (relPath) => {
    const parts = relPath.split("/");
    let parentMatches = null;
    let current = { excluded: false, matchInfo: new Array(rules.length).fill(false) };
    for (let i = 0; i < parts.length; i += 1) {
      current = evaluateStep(parts.slice(0, i + 1).join("/"), parentMatches);
      parentMatches = current.matchInfo;
    }
    return current;
  };

  const copyEntry = (relPath, parentMatches) => {
    const { excluded, matchInfo } = parentMatches ? evaluateStep(relPath, parentMatches) : evaluateWithAncestors(relPath);
    const src = path.join(repoRoot, ...relPath.split("/"));
    const dst = path.join(destination, ...relPath.split("/"));
    let stat;
    try {
      stat = lstatSync(src);
    } catch {
      throw new Error(`Runner build context input is missing: ${relPath}`);
    }
    if (stat.isDirectory()) {
      if (excluded && !canNegationMatchDescendant(relPath)) return false;
      let copiedAny = false;
      if (!excluded) {
        mkdirSync(dst, { recursive: true });
        copiedAny = true;
      }
      for (const name of readdirSync(src)) {
        if (copyEntry(`${relPath}/${name}`, matchInfo)) copiedAny = true;
      }
      return copiedAny;
    }
    if (excluded) return false;
    mkdirSync(path.dirname(dst), { recursive: true });
    if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(src), dst);
    } else if (stat.isFile()) {
      copyFileSync(src, dst);
      chmodSync(dst, stat.mode & 0o777);
    } else {
      throw new Error(`Runner build context input is not a file, directory, or symbolic link: ${relPath}`);
    }
    return true;
  };

  for (const input of RUNNER_IMAGE_CONTEXT_INPUTS) {
    if (!copyEntry(input, null)) {
      throw new Error(`Runner build context input is excluded by .dockerignore: ${input}`);
    }
  }
  return destination;
}

/**
 * @param {{
 *   repoRoot: string,
 *   directory: string,
 *   materializeContext?: typeof materializeRunnerBuildContext,
 *   computeIdentity?: typeof computeRunnerImageIdentity,
 *   lockState?: typeof runnerLockState,
 * }} input
 * @returns {{ consumable: boolean, lock: "current" | "behind" | null, detail: string, inputsDigest: string | null }}
 */
export function readRunnerInputs({
  repoRoot,
  directory,
  materializeContext = materializeRunnerBuildContext,
  computeIdentity = computeRunnerImageIdentity,
  lockState = runnerLockState,
}) {
  assert.ok(!existsSync(directory) || readdirSync(directory).length === 0, `${directory} is not empty`);
  mkdirSync(directory, { recursive: true });
  const write = (inputs) => {
    writeFileSync(path.join(directory, INPUTS_FILE), `${JSON.stringify(inputs, null, 2)}\n`);
    return inputs;
  };
  const dockerfilePath = path.join(repoRoot, RUNNER_IMAGE_DOCKERFILE);
  if (!EXPECTS_INPUTS_DIGEST.test(readFileSync(dockerfilePath, "utf8"))) {
    return write({
      consumable: false, lock: null, inputsDigest: null,
      detail: `the Dockerfile declares no ${RUNNER_EXPECT_INPUTS_DIGEST_ARGUMENT} argument, so its build cannot check a Runner it is given`,
    });
  }
  const contextDir = materializeContext({ repoRoot, destination: path.join(directory, "context") });
  const lock = lockState(contextDir);
  let inputsDigest = null;
  if (lock.state === "current") {
    const repoLockfile = path.join(repoRoot, "pnpm-lock.yaml");
    if (existsSync(repoLockfile)) {
      mkdirSync(contextDir, { recursive: true });
      copyFileSync(repoLockfile, path.join(contextDir, "pnpm-lock.yaml"));
    }
    copyFileSync(dockerfilePath, path.join(contextDir, RUNNER_IMAGE_DOCKERFILE));
    const identity = computeIdentity(contextDir);
    inputsDigest = identity?.digest ?? null;
    assert.match(inputsDigest ?? "", HEX_64, "The build computed no inputs digest");
    const identityDir = path.join(directory, "identity");
    mkdirSync(identityDir, { recursive: true });
    writeFileSync(path.join(identityDir, "runner-image-identity.json"), `${JSON.stringify(identity, null, 2)}\n`);
  }
  return write({ consumable: true, lock: lock.state, detail: lock.detail, inputsDigest });
}

function indexProblem(bytes, inputsDigest) {
  const index = JSON.parse(bytes.toString("utf8"));
  const named = index.annotations?.[RUNNER_INPUTS_DIGEST_LABEL];
  if (named !== inputsDigest) return `the full index names the inputs ${named ?? "(none)"}`;
  for (const platform of RUNNER_IMAGE_PLATFORMS) {
    const [os, architecture] = platform.split("/");
    const found = Array.isArray(index.manifests) && index.manifests.some((entry) =>
      entry?.platform?.os === os && entry.platform.architecture === architecture && DIGEST.test(entry.digest ?? ""));
    if (!found) return `the full index has no ${platform} image`;
  }
  return null;
}

/**
 * @param {{ consumable: boolean, lock: "current" | "behind" | null, detail?: string, inputsDigest: string | null }} inputs
 * @param {{ read?: typeof readRunnerImageManifest, credentials?: { username: string, password: string } | null }} [options]
 */
export async function resolveRunnerImage({ consumable, lock, detail: inputsDetail, inputsDigest }, { read = readRunnerImageManifest, credentials = null } = {}) {
  const inline = (reason, detail) => ({
    mode: "inline", reason, detail, inputsDigest: inputsDigest ?? "", image: "", slimImage: "", buildContexts: [], labels: [], buildArgs: [],
  });
  if (consumable !== true) return inline("unsupported", inputsDetail ?? "the build of this tree cannot check a Runner it is given");
  assert.ok(lock === "current" || lock === "behind", "The lockfile state must be current or behind");
  if (lock === "behind") return inline("lock-behind", "pnpm-lock.yaml is behind the Runner's manifests, so no image is published for this tree");
  assert.match(inputsDigest ?? "", HEX_64, "A tree with a current lockfile needs an inputs digest");
  try {
    const { full: fullTag } = runnerImageTags(inputsDigest);
    let fullIndex = null;
    const publication = await runnerPublicationState(inputsDigest, async (reference) => {
      const result = await read(reference, { credentials });
      if (reference === fullTag && result.state === "present") fullIndex = result.bytes;
      return result;
    });
    if (publication.state !== "published") return inline(publication.state, publication.detail);
    const problem = indexProblem(fullIndex, inputsDigest);
    if (problem) return inline("mismatch", `${fullTag}: ${problem}`);
    const image = `${RUNNER_IMAGE_NAME}@${publication.full}`;
    const slimImage = `${RUNNER_IMAGE_NAME}@${publication.slim}`;
    return {
      mode: "published", reason: "published", detail: publication.detail, inputsDigest, image, slimImage,
      buildContexts: [`runner-artifacts=docker-image://${image}`, `runner-artifacts-slim=docker-image://${slimImage}`],
      labels: [`${RUNNER_IMAGE_LABEL}=${image}`, `${RUNNER_INPUTS_DIGEST_LABEL}=${inputsDigest}`],
      buildArgs: [`${RUNNER_EXPECT_INPUTS_DIGEST_ARGUMENT}=${inputsDigest}`],
    };
  } catch (error) {
    return inline("unknown", `the lookup failed: ${message(error)}`);
  }
}

export function runnerImageRuns(runs, sha) {
  return runs.filter((run) => run?.head_sha === sha && run.event === "push" && run.head_branch === "master"
    && run.path === RUNNER_IMAGE_WORKFLOW_PATH && run.repository?.id === REPOSITORY_ID && run.head_repository?.id === REPOSITORY_ID);
}

export async function listRunnerImageRuns(sha, { token = "", fetchImpl = fetch, api } = {}) {
  assert.match(sha ?? "", REVISION, "The commit must be a full SHA");
  const endpoint = `/repos/${REPOSITORY}/actions/workflows/runner-image.yml/runs?head_sha=${sha}&event=push&branch=master&per_page=30`;
  if (api) {
    const body = await api(endpoint);
    assert.ok(Array.isArray(body?.workflow_runs), "GitHub API returned no list of workflow runs");
    return body.workflow_runs;
  }
  assert.ok(token, "A token is needed to list workflow runs");
  const response = await fetchImpl(
    `https://api.github.com${endpoint}`,
    { redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(30_000) },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`GitHub API: HTTP ${response.status}`);
  }
  const body = await response.json();
  assert.ok(Array.isArray(body?.workflow_runs), "GitHub API returned no list of workflow runs");
  return body.workflow_runs;
}

export async function waitForRunnerImage({
  sha, listRuns, resolve, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), limits = RUNNER_IMAGE_WAIT,
}) {
  const started = now();
  const waited = () => `${Math.round((now() - started) / 60_000)} min`;
  let failures = 0;
  for (;;) {
    let runs = null;
    try {
      runs = runnerImageRuns(await listRuns(sha), sha);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures >= limits.failures) {
        return { outcome: "unknown", detail: `could not list the Runner image runs of ${sha} (${message(error)})` };
      }
    }
    if (runs?.length === 0 && now() - started >= limits.listingMs) {
      return { outcome: "not-listed", detail: `no Runner image run of a master push of ${sha} was listed in ${waited()}` };
    }
    if (runs?.length > 0) {
      const named = runs.map((run) => `${run.html_url ?? run.id} (${run.status === "completed" ? run.conclusion : run.status})`).join(", ");
      if (runs.every((run) => run.status === "completed")) {
        return { outcome: "completed", detail: `waited ${waited()} for the Runner image run ${named}` };
      }
      const resolved = await resolve();
      if (resolved.mode === "published") return { outcome: "published", resolved, detail: `waited ${waited()} for the Runner image run ${named}` };
      const pushed = Math.min(started, ...runs.map((run) => Date.parse(run.created_at)).filter(Number.isFinite));
      if (now() - pushed >= limits.limitMs) {
        return {
          outcome: "limit",
          detail: `the Runner image run ${named} did not finish within ${Math.round(limits.limitMs / 60_000)} min of the push, after a wait of ${waited()}`,
        };
      }
    }
    await sleep(limits.pollMs);
  }
}

export async function resolveRunnerImageAfterWait({ resolve, wait }) {
  const first = await resolve();
  if (!WAITS_FOR.includes(first.reason)) return first;
  const waited = await wait(resolve);
  const last = waited.resolved ?? await resolve();
  return { ...last, detail: `${last.detail}; ${waited.detail}` };
}

/** @param {string[]} argv */
export function parseResolveArguments(argv) {
  const [command, flag, directory, ...rest] = argv;
  const wait = command === "resolve" && rest.length === 1 && rest[0] === "--wait";
  if (!["inputs", "resolve"].includes(command) || flag !== "--dir" || !directory || directory.startsWith("--") || (rest.length > 0 && !wait)) {
    throw new Error("Usage: runner-image-resolve.mjs inputs --dir <directory> | resolve --dir <directory> [--wait]");
  }
  return { command, directory: path.resolve(directory), wait };
}

/**
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv, repoRoot?: string, read?: typeof readRunnerImageManifest, readInputs?: typeof readRunnerInputs,
 *   log?: (line: string) => void, waitFor?: typeof waitForRunnerImage, fetchImpl?: typeof fetch,
 * }} [options]
 * @returns {Promise<Record<string, string>>}
 */
export async function runResolveCommand(argv, {
  env = process.env,
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  read = readRunnerImageManifest,
  readInputs = readRunnerInputs,
  log = console.error,
  waitFor = waitForRunnerImage,
  fetchImpl = fetch,
} = {}) {
  const { command, directory, wait } = parseResolveArguments(argv);
  if (command === "inputs") {
    const inputs = readInputs({ repoRoot, directory });
    return { lock: inputs.lock ?? "", inputs_digest: inputs.inputsDigest ?? "" };
  }
  const inputs = JSON.parse(readFileSync(path.join(directory, INPUTS_FILE), "utf8"));
  const resolve = () => resolveRunnerImage(inputs, { read, credentials: environmentCredentials(env) });
  const sha = env.GITHUB_SHA;
  const writeToken = env.GITHUB_TOKEN;
  const readToken = env.GITHUB_READ_TOKEN || writeToken;
  const resolved = wait
    ? await resolveRunnerImageAfterWait({
      resolve,
      wait: async () => {
        if (!REVISION.test(sha ?? "") || !readToken) return { outcome: "unknown", detail: "no commit or no token to find its Runner image run with" };
        const deadline = Date.now() + RUNNER_IMAGE_WAIT.limitMs;
        const api = createActionsReader({
          token: readToken,
          fallbackToken: env.GITHUB_READ_TOKEN && writeToken ? writeToken : undefined,
          tokenSource: env.GITHUB_TOKEN_SOURCE,
          fetchImpl,
          log,
          deadlineAt: () => deadline,
          maxRetryAfterMs: RUNNER_IMAGE_WAIT.limitMs,
        });
        try {
          return await waitFor({ sha, resolve, listRuns: (commit) => listRunnerImageRuns(commit, { api }) });
        } catch (error) {
          return { outcome: "unknown", detail: `the wait failed: ${message(error)}` };
        }
      },
    })
    : await resolve();
  log(`Runner image: ${resolved.mode} (${resolved.reason}: ${resolved.detail})`);
  if (resolved.mode === "inline") {
    log(`::notice title=Runner built inline::This image build makes its own Runner (${resolved.reason}: ${resolved.detail}).`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, [
      `Runner for an image build of this tree: **${resolved.mode}** (\`${resolved.reason}\`: ${resolved.detail})`,
      `- inputs digest: ${resolved.inputsDigest ? `\`${resolved.inputsDigest}\`` : "not computed"}`,
      ...(resolved.mode === "published" ? [`- full image: \`${resolved.image}\``, `- slim image: \`${resolved.slimImage}\``] : []),
      "",
    ].join("\n"));
  }
  return {
    mode: resolved.mode,
    reason: resolved.reason,
    inputs_digest: resolved.inputsDigest,
    image: resolved.image,
    slim_image: resolved.slimImage,
    build_contexts: resolved.buildContexts.join("\n"),
    labels: resolved.labels.join("\n"),
    build_args: resolved.buildArgs.join("\n"),
  };
}

/** @param {Record<string, string>} values written as $GITHUB_OUTPUT takes them, a value of several lines included */
export function formatOutputs(values) {
  return Object.entries(values).map(([name, value]) => {
    if (!value.includes("\n")) return `${name}=${value}`;
    const delimiter = `end-${randomUUID()}`;
    return `${name}<<${delimiter}\n${value}\n${delimiter}`;
  }).join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const text = formatOutputs(await runResolveCommand(process.argv.slice(2)));
    console.log(text);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${text}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
