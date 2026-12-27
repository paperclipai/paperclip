import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const adaptersDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../adapters");

// `...process.env` spreads that never become a child environment. Each entry
// is matched on the trimmed source line, so moving the line keeps it allowed
// but changing what it spreads into needs a fresh review.
const NON_SPAWN_PROCESS_ENV_SPREADS: Record<string, string[]> = {
  // Model resolution only.
  "claude-local/src/server/test.ts": [
    "const configuredModel = resolveClaudeModel(config.model, considerHostEnv ? { ...process.env, ...env } : env);",
  ],
  // Credential-mode detection only.
  "grok-local/src/server/execute.ts": [
    "config.managedAiConnection ? env : { ...process.env, ...env },",
  ],
  // Managed CODEX_HOME seeding on the host; not passed to the agent process.
  "codex-local/src/server/execute.ts": [
    "...process.env, CODEX_HOME: runtimeCredentialHome ?? resolveManagedCodexHomeDir(process.env, agent.companyId),",
  ],
};

async function listAdapterLaunchSources(): Promise<string[]> {
  const adapters = await readdir(adaptersDir, { withFileTypes: true });
  const files: string[] = [];
  for (const adapter of adapters) {
    if (!adapter.isDirectory()) continue;
    for (const name of ["execute.ts", "test.ts"]) {
      const relative = `${adapter.name}/src/server/${name}`;
      try {
        await readFile(path.join(adaptersDir, relative));
        files.push(relative);
      } catch {
        // Adapter without this launch path.
      }
    }
  }
  return files;
}

describe("adapter launch environment guard", () => {
  /** covers: AC-3 (spec: SOL-20046 §Acceptance) */
  it("AC_3 adapter execute/test sources do not spread process.env into a child env", async () => {
    const files = await listAdapterLaunchSources();
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    const unusedAllowances = new Set(
      Object.entries(NON_SPAWN_PROCESS_ENV_SPREADS).flatMap(([file, lines]) => lines.map((line) => `${file}: ${line}`)),
    );
    for (const file of files) {
      const source = await readFile(path.join(adaptersDir, file), "utf8");
      source.split("\n").forEach((line, index) => {
        if (!/\.\.\.\s*process\.env\b/.test(line)) return;
        const trimmed = line.trim();
        if (NON_SPAWN_PROCESS_ENV_SPREADS[file]?.includes(trimmed)) {
          unusedAllowances.delete(`${file}: ${trimmed}`);
          return;
        }
        violations.push(`${file}:${index + 1}: ${trimmed}`);
      });
    }

    // Spawn envs must come from buildAgentProcessEnv, which drops ambient
    // server credentials such as LANGFUSE_* before explicit values apply.
    expect(violations).toEqual([]);
    expect([...unusedAllowances]).toEqual([]);
  });
});
