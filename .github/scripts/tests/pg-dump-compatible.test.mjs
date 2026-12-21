import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const scriptPath = path.join(root, "scripts/pg-dump-compatible.sh");

function writeExecutable(file, content) {
  writeFileSync(file, content, "utf8");
  chmodSync(file, 0o755);
}

function fixture() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "pg-dump-compatible-"));
  const clientRoot = path.join(tmp, "postgresql");
  for (const major of ["14", "15", "16", "17", "18"]) {
    const bin = path.join(clientRoot, major, "bin");
    mkdirSync(bin, { recursive: true });
    writeExecutable(path.join(bin, "pg_dump"), `#!/bin/sh
printf 'pg_dump-${major}'
printf ' <%s>' "$@"
printf '\\n'
`);
  }
  const psql = path.join(tmp, "psql");
  writeExecutable(psql, `#!/bin/sh
printf '%s\\n' "$FAKE_SERVER_VERSION_NUM"
`);
  return {
    tmp,
    env: {
      ...process.env,
      PAPERCLIP_POSTGRES_CLIENT_ROOT: clientRoot,
      PAPERCLIP_PSQL_SELECTOR_PATH: psql,
    },
  };
}

for (const major of ["14", "15", "16", "17", "18"]) {
  test(`selects the matching PostgreSQL ${major} dump client`, () => {
    const { tmp, env } = fixture();
    try {
      const result = spawnSync("sh", [
        scriptPath,
        "--dbname=postgresql://paperclip:secret@db.example/paperclip",
        "--format=plain",
      ], {
        env: { ...env, FAKE_SERVER_VERSION_NUM: `${major}0001` },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, new RegExp(`^pg_dump-${major} `));
      assert.match(result.stdout, / <--format=plain>/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("uses the PostgreSQL 18 client for version-only probes without a database", () => {
  const { tmp, env } = fixture();
  try {
    const result = spawnSync("sh", [scriptPath, "--version"], {
      env,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "pg_dump-18 <--version>\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("fails explicitly when the server has no matching installed client", () => {
  const { tmp, env } = fixture();
  try {
    const result = spawnSync("sh", [
      scriptPath,
      "--dbname=postgresql://paperclip:secret@db.example/paperclip",
    ], {
      env: { ...env, FAKE_SERVER_VERSION_NUM: "130012" },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No pg_dump client is installed for PostgreSQL 13/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
