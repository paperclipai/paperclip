import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUNDLED_PLUGIN_CATALOG } from "../services/bundled-plugins.js";

/**
 * Drift guard for the explicit preview image (Dockerfile `cloud` target).
 *
 * The preview image builds the sandbox-provider plugins named in the
 * CLOUD_BUNDLED_PLUGINS build arg so managed instances can auto-install
 * them from the bundled catalog at boot. The Dockerfile default and
 * BUNDLED_PLUGIN_CATALOG must agree even after the recurring public cloud
 * publisher is retired. Explicit previews still use this build target.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");
const workflow = readFileSync(path.join(repoRoot, ".github", "retired-workflows", "docker.yml"), "utf8");

function parseList(source: string, pattern: RegExp, label: string): string[] {
  const match = source.match(pattern);
  expect(match, `${label} must declare CLOUD_BUNDLED_PLUGINS`).toBeTruthy();
  const names = (match?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
  expect(names.length, `${label} CLOUD_BUNDLED_PLUGINS must not be empty`).toBeGreaterThan(0);
  return names;
}

const dockerfileDefault = parseList(
  dockerfile,
  /^ARG CLOUD_BUNDLED_PLUGINS="([^"]*)"/m,
  "Dockerfile",
);

describe("cloud image bundled plugins", () => {
  it.each(dockerfileDefault)(
    "plugin %s is buildable and resolvable by the auto-installer",
    (name) => {
      const dir = path.join(repoRoot, "packages", "plugins", "sandbox-providers", name);
      expect(existsSync(dir), `${dir} must exist`).toBe(true);
      expect(
        existsSync(path.join(dir, "src", "manifest.ts")),
        `${name} must have src/manifest.ts so the build produces dist/manifest.js`,
      ).toBe(true);
      const packageJson = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      expect(packageJson.scripts?.build, `${name} must have a build script`).toBeTruthy();

      // The auto-installer resolves catalog keys to relative paths; a plugin
      // baked into the image but absent from the catalog (or vice versa)
      // can never be auto-installed.
      const catalogEntry = BUNDLED_PLUGIN_CATALOG.find(
        (entry) => entry.relativePath === `sandbox-providers/${name}`,
      );
      expect(catalogEntry, `${name} must be listed in BUNDLED_PLUGIN_CATALOG`).toBeTruthy();
    },
  );

  it("pins the default image build to the production target", () => {
    // The Dockerfile's final stage is `cloud`; without an explicit target
    // the workflow's main build would silently publish the cloud variant
    // to the self-hosted tags.
    expect(workflow).toMatch(/^\s*target: production$/m);
  });

  it("throttles the docker workflow with cancel-in-progress: false at the workflow level", () => {
    // Workflow-level concurrency keeps cancel-in-progress: false so an
    // admitted in-flight image build always finishes. Canonical master pushes
    // use a per-SHA group gated by the lightweight `admit` job (which shares
    // `docker-master-admit` with cancel-in-progress: true to coalesce waiting
    // commits), while tags, forks, and workflow_dispatch keep `docker-<ref>`.
    const topConcurrency = workflow.slice(workflow.indexOf("\nconcurrency:\n"), workflow.indexOf("\njobs:\n"));
    expect(topConcurrency).toMatch(/^concurrency:$/m);
    expect(topConcurrency).toContain(
      "group: ${{ github.event_name == 'push' && github.ref == 'refs/heads/master' && github.repository == 'paperclipai/paperclip' && github.repository_id == '1170821064' && format('docker-master-{0}', github.sha) || format('docker-{0}', github.ref) }}",
    );
    expect(topConcurrency).toContain("cancel-in-progress: false");
    expect(topConcurrency).not.toContain("cancel-in-progress: true");

    // Only the lightweight `admit` job may cancel-in-progress; build and
    // publish jobs must never cancel an active run.
    const cancelTrueMatches = workflow.match(/cancel-in-progress:\s*true/g) ?? [];
    expect(cancelTrueMatches).toHaveLength(1);
    const admitJob = workflow.slice(workflow.indexOf("\n  admit:\n"), workflow.indexOf("\n  macos_runner_runtime:\n"));
    expect(admitJob).toContain("group: docker-master-admit");
    expect(admitJob).toContain("cancel-in-progress: true");
  });
});
