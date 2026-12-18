import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, test } from "vitest";

import { testEnvironment } from "./test.js";

let tempDir: string;
let originalPath: string | undefined;

async function writeScript(name: string, body: string) {
  const file = path.join(tempDir, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
  await chmod(file, 0o755);
  return file;
}

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "hermes-python-check-"));
  originalPath = process.env.PATH;
  // An old system python3 comes first on PATH, as on stock macOS.
  await writeScript("python3", "echo 'Python 3.9.6'");
  process.env.PATH = `${tempDir}:${originalPath ?? ""}`;
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await rm(tempDir, { recursive: true, force: true });
});

test("uses the Python version Hermes reports instead of the python3 on PATH", async () => {
  const cliPath = await writeScript(
    "fake-hermes",
    "printf 'Hermes Agent v0.23.6\\nInstall method: git\\nPython: 3.14.9\\n'",
  );

  const result = await testEnvironment({
    companyId: "company-test",
    adapterType: "hermes_local",
    config: { hermesCommand: cliPath },
  });

  expect(result.checks.some((check) => check.code === "hermes_python_old")).toBe(false);
  expect(result.checks.some((check) => check.code === "hermes_python_missing")).toBe(false);
});

test("reports an old Python when Hermes itself runs on one", async () => {
  const cliPath = await writeScript(
    "fake-hermes",
    "printf 'Hermes Agent v0.23.6\\nPython: 3.9.18\\n'",
  );

  const result = await testEnvironment({
    companyId: "company-test",
    adapterType: "hermes_local",
    config: { hermesCommand: cliPath },
  });

  const check = result.checks.find((entry) => entry.code === "hermes_python_old");
  expect(check?.level).toBe("error");
  expect(check?.message).toContain("3.9.18");
});

test("falls back to python3 on PATH when Hermes does not report its Python", async () => {
  const cliPath = await writeScript("fake-hermes", "echo 'fake-hermes 1.2.3'");

  const result = await testEnvironment({
    companyId: "company-test",
    adapterType: "hermes_local",
    config: { hermesCommand: cliPath },
  });

  expect(result.checks.some((check) => check.code === "hermes_python_old")).toBe(true);
});
