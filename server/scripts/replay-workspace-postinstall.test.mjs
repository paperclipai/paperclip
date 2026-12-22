import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "vitest";
import { replayWorkspacePostinstalls } from "../../scripts/replay-workspace-postinstall.mjs";

for (const exitCode of [0, 7]) {
  test(`failed replay waits for a sibling hook that exits with ${exitCode}`, async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "replay-postinstall-"));
    const marker = path.join(tmp, "finished");
    const rootMarker = path.join(tmp, "root-ran");
    try {
      mkdirSync(path.join(tmp, "packages/alpha"), { recursive: true });
      mkdirSync(path.join(tmp, "server"));
      writeFileSync(path.join(tmp, "package.json"), JSON.stringify({
        name: "root",
        scripts: { postinstall: "node root.cjs" },
      }));
      writeFileSync(path.join(tmp, "root.cjs"), "require('node:fs').writeFileSync('root-ran', '')");
      writeFileSync(path.join(tmp, "packages/alpha/package.json"), JSON.stringify({
        name: "@test/alpha",
        scripts: { postinstall: "node hook.cjs" },
      }));
      writeFileSync(path.join(tmp, "packages/alpha/hook.cjs"), `
        setTimeout(() => {
          require('node:fs').writeFileSync(process.env.MARKER, 'finished');
          process.exit(${exitCode});
        }, 500);
      `);
      writeFileSync(path.join(tmp, "server/package.json"), JSON.stringify({
        name: "@test/server",
        scripts: { postinstall: 'node -e "process.exit(3)"' },
      }));

      await assert.rejects(
        replayWorkspacePostinstalls(tmp, { ...process.env, MARKER: marker }),
        { message: `postinstall in ${exitCode === 0 ? "server" : "packages/alpha"} exited with ${exitCode === 0 ? 3 : exitCode}` },
      );
      assert.ok(existsSync(marker), "sibling hook must finish before replay rejects");
      assert.equal(existsSync(rootMarker), false);
    } finally {
      if (!existsSync(marker)) await setTimeout(1000);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
