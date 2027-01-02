import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * Drift guard for where the production image gets its OS-level tools.
 * Debian's packages for some tools lag upstream security fixes, and an
 * image layer that never re-runs `apt-get upgrade` keeps old libraries.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");

function stageBody(stageName: string): string {
  const froms = [...dockerfile.matchAll(/^FROM .*$/gm)];
  const startIdx = froms.findIndex((m) => new RegExp(`\\bAS ${stageName}\\s*$`).test(m[0]));
  expect(startIdx, `Dockerfile must declare a '${stageName}' stage`).toBeGreaterThanOrEqual(0);
  return dockerfile.slice(froms[startIdx].index ?? 0, froms[startIdx + 1]?.index ?? dockerfile.length);
}

it("installs the GitHub CLI from a checksum-pinned upstream release, not from Debian", () => {
  for (const line of dockerfile.matchAll(/apt-get install[^\n]*/g)) {
    expect(line[0].split(/\s+/), "Debian's gh package lags upstream security fixes").not.toContain("gh");
  }
  const gh = stageBody("gh-client");
  expect(gh).toMatch(/sha256sum -c gh\.sha256/);
  expect(gh).toMatch(/amd64\) digest=[0-9a-f]{64} ;;/);
  expect(gh).toMatch(/arm64\) digest=[0-9a-f]{64} ;;/);
  expect(stageBody("production")).toMatch(/^COPY --from=gh-client \/out\/bin\/gh \/usr\/local\/bin\/gh$/m);
});

it("applies Debian security updates and purges global npm caches in the weekly-refreshed production tool layer", () => {
  const production = stageBody("production");
  const epoch = production.indexOf('echo "cli-tools-epoch: ${CLI_TOOLS_CACHE_EPOCH}"');
  const npmCleanup = production.indexOf("rm -rf /root/.npm /root/.cache");
  const upgrade = production.indexOf("apt-get upgrade -y");
  expect(epoch).toBeGreaterThanOrEqual(0);
  expect(npmCleanup).toBeGreaterThan(epoch);
  expect(upgrade, "the upgrade must run in the layer the weekly epoch refreshes").toBeGreaterThan(epoch);
  expect(production.slice(epoch, Math.max(npmCleanup, upgrade))).not.toMatch(/^RUN /m);
});

it("installs the bundled agent CLIs by default and skips them only when INSTALL_AGENT_CLIS is not true", () => {
  const production = stageBody("production");
  expect(production).toMatch(/^ARG INSTALL_AGENT_CLIS=true$/m);
  const install = production.match(/^.*npm install --global[^\n]*$/m)?.[0] ?? "";
  expect(install).toMatch(/if \[ "\$\{INSTALL_AGENT_CLIS\}" = "true" \]; then npm install --global .*@anthropic-ai\/claude-code@latest.*; fi/);
});
