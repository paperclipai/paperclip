import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  canProbeSkillListing,
  parseSkillListingProbeOutput,
  probeClaudeSkillListing,
  renderSkillListingSection,
} from "./skill-listing-probe.js";

const listing = "- ralph-code: Use when ralph needs an issue implemented.\n- mattpocock-skills:tdd: Test-driven development.";
const attachmentLine = JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: listing, skillCount: 2 } });

describe("skill listing probe", () => {
  const cleanup: string[] = [];
  afterEach(async () => {
    while (cleanup.length > 0) await rm(cleanup.pop()!, { recursive: true, force: true });
  });

  it("reads the listing from the session file of a no-network Claude start and deletes the file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-skill-probe-"));
    cleanup.push(root);
    const configDir = path.join(root, "config");
    const fakeClaude = path.join(root, "claude");
    // Stands in for Claude Code: refuses to run unless pointed at the refused
    // address, then writes its session file like the real CLI does.
    await writeFile(fakeClaude, [
      "#!/bin/sh",
      '[ "$ANTHROPIC_BASE_URL" = "http://127.0.0.1:9" ] || exit 3',
      '[ "$CLAUDE_CODE_MAX_RETRIES" = "0" ] || exit 4',
      'while [ "$#" -gt 0 ]; do [ "$1" = "--session-id" ] && sid="$2"; shift; done',
      'mkdir -p "$CLAUDE_CONFIG_DIR/projects/-work/$sid"',
      `printf '%s\\n' '{"type":"user"}' '${attachmentLine}' > "$CLAUDE_CONFIG_DIR/projects/-work/$sid.jsonl"`,
      "exit 1",
    ].join("\n"));
    await chmod(fakeClaude, 0o755);

    const found = await probeClaudeSkillListing({
      runId: "probe-test",
      target: null,
      command: fakeClaude,
      args: ["--print", "--add-dir", root],
      cwd: root,
      executionCwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: configDir },
    });

    expect(found).toBe(listing);
    expect(await readdir(path.join(configDir, "projects", "-work"))).toEqual([]);
  });

  it("returns no listing when Claude Code writes none", async () => {
    expect(parseSkillListingProbeOutput("")).toBeNull();
    expect(parseSkillListingProbeOutput('{"type":"skill_listing" not json')).toBeNull();
    expect(parseSkillListingProbeOutput(JSON.stringify({ attachment: { type: "skill_listing", content: "  " } }))).toBeNull();
    expect(parseSkillListingProbeOutput(`login banner\n${attachmentLine}\n`)).toBe(listing);
  });

  it("does not probe providers that ignore the refused address", () => {
    expect(canProbeSkillListing({})).toBe(true);
    expect(canProbeSkillListing({ CLAUDE_CODE_USE_BEDROCK: "0" })).toBe(true);
    expect(canProbeSkillListing({ CLAUDE_CODE_USE_BEDROCK: "1" })).toBe(false);
    expect(canProbeSkillListing({ CLAUDE_CODE_USE_VERTEX: "true" })).toBe(false);
  });

  it("renders the same bytes for the same listing", () => {
    expect(renderSkillListingSection(listing)).toBe(renderSkillListingSection(listing));
    expect(renderSkillListingSection(listing).endsWith(listing)).toBe(true);
  });
});
