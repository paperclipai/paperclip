import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_MAX_RSS_BYTES,
  isValidMaxRssBytes,
  MAX_RSS_VARIABLE,
  parseMaxRssFlag,
  resolveMaxRssBytes,
  runTsc,
  tscBudgetBytesForCheckers,
} from "./run-tsc.mjs";

const MIB = 1024 ** 2;

function writeFakeTsc(root) {
  mkdirSync(path.join(root, "node_modules", "typescript", "bin"), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, "node_modules", "typescript", "bin", "tsc"),
    [
      "#!/usr/bin/env node",
      "const bytes = Number(process.env.FAKE_TSC_ALLOC_BYTES || 0);",
      "if (bytes > 0) {",
      "  const keep = Buffer.allocUnsafe(bytes);",
      "  keep.fill(1);",
      "  if (keep[0] !== 1) process.exit(2);",
      "}",
      "if (process.env.FAKE_TSC_EXIT_AFTER_MS) {",
      "  setTimeout(() => process.exit(0), Number(process.env.FAKE_TSC_EXIT_AFTER_MS));",
      "} else if (process.env.FAKE_TSC_HANG === '1') {",
      "  setInterval(() => {}, 1000);",
      "}",
      "",
    ].join("\n"),
  );
}

function scratchDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), `${prefix}-${process.pid}-`));
}

function captureStderr(run) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    chunks.push(chunk.toString());
    return true;
  };
  try {
    return { result: run(), output: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
}

test("tscBudgetBytesForCheckers scales with the checker count", () => {
  const one = tscBudgetBytesForCheckers(1);
  assert.ok(one > 4 * 1024 ** 3);
  assert.ok(one < 8 * 1024 ** 3);
  assert.ok(tscBudgetBytesForCheckers(3) > tscBudgetBytesForCheckers(2));
  assert.ok(tscBudgetBytesForCheckers(6) > tscBudgetBytesForCheckers(4));
  assert.equal(tscBudgetBytesForCheckers(0), tscBudgetBytesForCheckers(1));
});

test("parseMaxRssFlag strips the flag and keeps tsc arguments", () => {
  assert.deepEqual(parseMaxRssFlag(["-b"]), { tscArgs: ["-b"], bytes: undefined });
  assert.deepEqual(parseMaxRssFlag(["--max-rss-bytes", "5", "-b"]), { tscArgs: ["-b"], bytes: 5 });
  assert.deepEqual(parseMaxRssFlag(["--max-rss-bytes=7", "-p", "tsconfig.json"]), {
    tscArgs: ["-p", "tsconfig.json"],
    bytes: 7,
  });
  assert.deepEqual(parseMaxRssFlag(["--max-rss-bytes"]), { tscArgs: [], bytes: Number.NaN });
});

test("resolveMaxRssBytes defaults to 4 GiB", () => {
  assert.equal(resolveMaxRssBytes({}), DEFAULT_MAX_RSS_BYTES);
  assert.equal(
    resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "" }),
    DEFAULT_MAX_RSS_BYTES,
  );
});

test("resolveMaxRssBytes honors a positive integer override", () => {
  assert.equal(
    resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: `${512 * MIB}` }),
    512 * MIB,
  );
});

test("resolveMaxRssBytes falls back to the default on a bad override instead of disabling the guard", () => {
  assert.equal(
    resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "0" }),
    DEFAULT_MAX_RSS_BYTES,
  );
  assert.equal(
    resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "-5" }),
    DEFAULT_MAX_RSS_BYTES,
  );
  assert.equal(
    resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "big" }),
    DEFAULT_MAX_RSS_BYTES,
  );
  assert.equal(
    resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "1.5" }),
    DEFAULT_MAX_RSS_BYTES,
  );
});

test("resolveMaxRssBytes prefers the environment over the flag and the flag over the default", () => {
  assert.equal(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: `${512 * MIB}` }, 256 * MIB), 512 * MIB);
  assert.equal(resolveMaxRssBytes({}, 256 * MIB), 256 * MIB);
  assert.equal(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "bad" }, 256 * MIB), 256 * MIB);
  assert.equal(resolveMaxRssBytes({}, Number.NaN), DEFAULT_MAX_RSS_BYTES);
});

test("isValidMaxRssBytes accepts only positive integers", () => {
  assert.equal(isValidMaxRssBytes("1"), true);
  assert.equal(isValidMaxRssBytes(512 * MIB), true);
  assert.equal(isValidMaxRssBytes(""), false);
  assert.equal(isValidMaxRssBytes("0"), false);
  assert.equal(isValidMaxRssBytes("-5"), false);
  assert.equal(isValidMaxRssBytes("1.5"), false);
  assert.equal(isValidMaxRssBytes("big"), false);
  assert.equal(isValidMaxRssBytes(undefined), false);
});

test(
  "runTsc runs a compiler that stays under the cap to completion",
  { skip: process.platform !== "linux" },
  () => {
    const root = scratchDir("run-tsc-under-cap");
    try {
      writeFakeTsc(root);
      const env = {
        ...process.env,
        FAKE_TSC_ALLOC_BYTES: `${64 * MIB}`,
        [MAX_RSS_VARIABLE]: `${512 * MIB}`,
      };

      const { result, output } = captureStderr(() =>
        runTsc([], { cwd: root, env }),
      );

      assert.equal(result.status, 0);
      assert.equal(result.signal, null);
      assert.equal(output, "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "runTsc kills a compiler that passes the cap and reports the breach",
  { skip: process.platform !== "linux" },
  () => {
    const root = scratchDir("run-tsc-over-cap");
    try {
      writeFakeTsc(root);
      const env = {
        ...process.env,
        FAKE_TSC_ALLOC_BYTES: `${384 * MIB}`,
        FAKE_TSC_EXIT_AFTER_MS: "15000",
        [MAX_RSS_VARIABLE]: `${128 * MIB}`,
      };

      const { result, output } = captureStderr(() =>
        runTsc([], { cwd: root, env }),
      );

      assert.equal(result.status, 1);
      assert.equal(result.signal, "SIGKILL");
      assert.match(output, /memory cap exceeded/);
      assert.match(output, new RegExp(MAX_RSS_VARIABLE));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "runTsc honors a maxRssBytes option as an explicit cap",
  { skip: process.platform !== "linux" },
  () => {
    const root = scratchDir("run-tsc-option-cap");
    try {
      writeFakeTsc(root);
      const env = { ...process.env, FAKE_TSC_ALLOC_BYTES: `${384 * MIB}`, FAKE_TSC_EXIT_AFTER_MS: "15000" };
      delete env[MAX_RSS_VARIABLE];

      const { result, output } = captureStderr(() => runTsc([], { cwd: root, env, maxRssBytes: 128 * MIB }));

      assert.equal(result.status, 1);
      assert.equal(result.signal, "SIGKILL");
      assert.match(output, /memory cap exceeded/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("runTsc reports a missing compiler as a nonzero status instead of throwing", () => {
  const root = scratchDir("run-tsc-missing-tsc");
  try {
    const { result } = captureStderr(() => runTsc([], { cwd: root, env: {} }));
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
