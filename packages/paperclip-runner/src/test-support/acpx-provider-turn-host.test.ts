import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AcpxRuntimeHost } from "./acpx-provider-turn-host.mjs";

const roots: string[] = [];

afterEach(() => {
  delete process.env.PAPERCLIP_TEST_OUTPUT_ROOT;
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("acpx-provider-turn-host observed output", () => {
  it("writes observed.json atomically without exposing empty reads or leftover temp files", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-turn-host-"));
    roots.push(root);
    process.env.PAPERCLIP_TEST_OUTPUT_ROOT = root;

    const host = Object.create(AcpxRuntimeHost.prototype) as { cycles: null };
    host.cycles = null;
    AcpxRuntimeHost.prototype.providerCycles.call(host);

    const observedPath = join(root, "observed.json");
    const readerScript = [
      'import { existsSync, readFileSync } from "node:fs";',
      "const target = process.argv[1];",
      "const stopAt = Date.now() + 800;",
      "let reads = 0;",
      "while (Date.now() < stopAt) {",
      "  if (!existsSync(target)) continue;",
      '  const parsed = JSON.parse(readFileSync(target, "utf8"));',
      "  if (parsed.listenerRegistered !== true) {",
      '    throw new Error("missing listenerRegistered in observed.json");',
      "  }",
      "  reads += 1;",
      "}",
      "console.log(JSON.stringify({ reads }));",
    ].join("\n");

    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", readerScript, observedPath],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    let running = true;
    const exitPromise = new Promise<{ code: number | null }>((resolve) => {
      child.once("close", (code) => {
        running = false;
        resolve({ code });
      });
    });

    while (running) {
      for (let i = 0; i < 20; i += 1) {
        AcpxRuntimeHost.prototype.providerCycles.call(host);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    const { code } = await exitPromise;
    expect({ code, stderr, stdout }).toMatchObject({ code: 0, stderr: "" });
    const summary = JSON.parse(stdout.trim()) as { reads: number };
    expect(summary.reads).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(observedPath, "utf8"))).toEqual({ listenerRegistered: true });
    expect(readdirSync(root)).toEqual(["observed.json"]);
  });
});
