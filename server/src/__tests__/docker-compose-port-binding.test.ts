import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const compose = readFileSync(path.join(repoRoot, "docker", "docker-compose.yml"), "utf8");

describe("docker/docker-compose.yml database port", () => {
  it("publishes PostgreSQL on the loopback interface only", () => {
    expect(compose).toMatch(/^\s+- "127\.0\.0\.1:5432:5432"\s*$/m);
    expect(compose).not.toMatch(/^\s+- "5432:5432"\s*$/m);
  });
});
