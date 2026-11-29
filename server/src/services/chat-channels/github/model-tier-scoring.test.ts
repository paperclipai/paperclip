import { describe, expect, it } from "vitest";
import { defaultGitHubModelTierRules } from "@paperclipai/shared";
import { scoreModelTier, type ScoredPullRequestFile } from "./model-tier-scoring.js";

function file(filename: string, added: string[], removed: string[] = [], overrides: Partial<ScoredPullRequestFile> = {}): ScoredPullRequestFile {
  const patch = ["@@ -1,1 +1,1 @@", ...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`)].join("\n");
  return { filename, status: "modified", additions: added.length, deletions: removed.length, patch, ...overrides };
}

function score(files: ScoredPullRequestFile[], options: { ignoredPaths?: string[]; truncated?: boolean } = {}) {
  return scoreModelTier({ files, ignoredPaths: options.ignoredPaths ?? [], truncated: options.truncated ?? false });
}

function categories(result: ReturnType<typeof scoreModelTier>) {
  return result.reasons.map((reason) => `${reason.signal}:${reason.category}`);
}

describe("model tier scoring", () => {
  it("keeps a small plain change on low", () => {
    const result = score([file("src/format/date.ts", ["  return value.toISOString().slice(0, 10);"], ["  return value.toISOString();"])]);
    expect(result.tier).toBe("low");
    expect(result.reasons).toEqual([]);
  });

  it("goes high for one sensitive line even in a tiny change", () => {
    const result = score([file("src/users/service.ts", ["  if (!user.mfaEnrolled) throw new ForbiddenException();"])]);
    expect(result.tier).toBe("high");
    expect(categories(result)).toContain("sensitive:auth");
  });

  it("goes high for a side effect even in a tiny change", () => {
    const result = score([file("src/users/user.dto.ts", ["  @ApiProperty() nickname?: string;"])]);
    expect(result.tier).toBe("high");
    expect(categories(result)).toEqual(expect.arrayContaining(["side_effect:api_contract"]));
  });

  it("goes max when a critical sensitive change also changes a contract", () => {
    const result = score([
      file("src/tenants/tenants.repository.ts", ["  return this.repo.find({ where: { tenantId: ctx.tenantId } });"]),
      file("src/migrations/0042-add-tenant-column.ts", ["  await queryRunner.query(`ALTER TABLE users ADD COLUMN tenant_id uuid`);"]),
    ]);
    expect(result.tier).toBe("max");
    expect(categories(result)).toEqual(expect.arrayContaining(["sensitive:tenant_isolation", "side_effect:schema"]));
  });

  it("goes max when a critical sensitive change is also large", () => {
    const lines = Array.from({ length: 450 }, (_, index) => `  const step${index} = compute(${index});`);
    const result = score([file("src/auth/token-refresh.ts", [...lines, "  const decoded = jwt.verify(token, key);"])]);
    expect(result.tier).toBe("max");
    expect(categories(result)).toEqual(expect.arrayContaining(["size:size", "sensitive:auth"]));
  });

  it("does not let size alone go past high", () => {
    const lines = Array.from({ length: 900 }, (_, index) => `  const label${index} = "row ${index}";`);
    const result = score([file("src/report/labels.ts", lines)]);
    expect(result.tier).toBe("high");
    expect(categories(result)).toEqual(["size:size"]);
  });

  it("goes max for three kinds of side effects", () => {
    const result = score([
      file("src/users/users.controller.ts", ["  @Get(':id/history')"]),
      file("src/events/user-events.ts", ["  this.kafka.emit('user.updated', payload);"]),
      file("package.json", ['    "zod": "^4.1.0",'], ['    "zod": "^3.23.0",']),
    ]);
    expect(result.tier).toBe("max");
    expect(categories(result)).toEqual(expect.arrayContaining(["side_effect:api_contract", "side_effect:events", "side_effect:dependencies"]));
  });

  it("finds sensitive words inside camelCase names", () => {
    expect(categories(score([file("src/users/service.ts", ["  await this.validateUserPassword(input);"])]))).toContain("sensitive:auth");
    expect(categories(score([file("src/users/service.ts", ["  const keyMaterial = await this.kms.generateDataKey();"])]))).toContain("sensitive:crypto_secrets");
    expect(categories(score([file("src/daemon/trust.ts", ["  activations.forEach((activation) => latest.set(activation.spkiSha256, activation));"])]))).toContain("sensitive:crypto_secrets");
    expect(categories(score([file("src/daemon/trust.ts", ["  const previous = readTrustAnchorHistory(path);"])]))).toContain("sensitive:crypto_secrets");
  });

  it("counts a tenant key only where it scopes data", () => {
    expect(score([file("src/users/view.ts", ["  const label = `Tenant ${tenantId}`;"])]).tier).toBe("low");
    expect(score([file("src/users/view.ts", ["  if (row.tenantId !== ctx.tenantId) return null;"])]).tier).toBe("high");
  });

  it("ignores comments, imports, tests, docs and lock files", () => {
    const result = score([
      file("src/users/service.ts", ["  // check the password policy later", "import { AuthGuard } from './auth.guard';"]),
      file("src/users/service.spec.ts", ["  expect(jwt.verify(token)).toBeTruthy();"]),
      file("docs/security.md", ["Passwords are hashed with bcrypt."]),
      file("pnpm-lock.yaml", ["  bcrypt: 6.0.0"]),
    ]);
    expect(result.tier).toBe("low");
    expect(result.codeFiles).toBe(1);
  });

  it("reads removed lines too, so deleting a guard is sensitive", () => {
    const result = score([file("src/users/users.controller.ts", ["  @Get()"], ["  @UseGuards(AuthGuard)", "  @Get()"])]);
    expect(categories(result)).toEqual(expect.arrayContaining(["sensitive:access_control", "side_effect:api_contract"]));
    expect(result.tier).toBe("max");
  });

  it("treats a removed export as a side effect on its consumers, but not an edited one", () => {
    const result = score([file("src/util/strings.ts", [], ["export function slugify(value: string) {"])]);
    expect(categories(result)).toContain("side_effect:public_exports");
    expect(result.tier).toBe("high");
    const edited = score([file("src/util/strings.ts", ["export function slugify(value: string, separator = '-') {"], ["export function slugify(value: string) {"])]);
    expect(edited.tier).toBe("low");
    expect(categories(score([file("packages/shared/src/index.ts", [], ["export const LIMIT = 5;"])]))).toContain("side_effect:shared_code");
    expect(score([file("packages/shared/src/format.ts", ["  return value.trim();"])]).tier).toBe("low");
  });

  it("ignores words that only appear in strings, labels and in-memory collections", () => {
    expect(score([file("src/ui/labels.ts", ["  return t('devices.install.stage.certificate');", "  echo 'it starts at the next login'"])]).tier).toBe("low");
    expect(score([file("src/cli/open.ts", ["  const argv = await inConsoleSession('open', [path]);"])]).tier).toBe("low");
    expect(score([file("src/sync/hash.ts", ["  return createHash('sha256').update(payload).digest('hex');"])]).tier).toBe("low");
    expect(score([file("src/pdf/read.ts", ["  const header = /^(\\d+) obj/.exec(raw.slice(at, at + 32));", "  reading.delete(tracked);"])]).tier).toBe("low");
    expect(categories(score([file("src/users/users.repository.ts", ["  await this.usersRepository.delete({ id });"])]))).toContain("sensitive:destructive");
    expect(categories(score([file("src/jobs/run.ts", ["  const child = spawn('sh', ['-c', command]);"])]))).toContain("sensitive:injection");
    expect(categories(score([file("src/db/migrate.ts", ["  await queryRunner.query(`DELETE FROM users WHERE stale`);"])]))).toContain("sensitive:destructive");
  });

  it("never keeps an unread change on low", () => {
    const missingPatch = score([file("src/big/generated-client.ts", [], [], { additions: 5000, deletions: 0, patch: null })]);
    expect(missingPatch.tier).toBe("high");
    expect(categories(missingPatch)).toContain("unverified:patch_unavailable");
    const truncated = score([file("src/format/date.ts", ["  return 1;"])], { truncated: true });
    expect(truncated.tier).toBe("high");
    expect(categories(truncated)).toContain("unverified:file_list_truncated");
  });

  it("skips ignored paths and honours configured path rules", () => {
    expect(score([file("dist/auth/bundle.js", ["  jwt.verify(token)"])], { ignoredPaths: ["**/dist/**"] }).tier).toBe("low");
    const rules = { ...defaultGitHubModelTierRules(), maxPaths: ["src/billing/**"], sensitivePaths: ["src/payments/**"] };
    expect(scoreModelTier({ files: [file("src/billing/invoice.ts", ["  total += 1;"])], ignoredPaths: [], truncated: false, rules }).tier).toBe("max");
    expect(scoreModelTier({ files: [file("src/payments/charge.ts", ["  total += 1;"])], ignoredPaths: [], truncated: false, rules }).tier).toBe("high");
  });

  it("uses the configured size thresholds", () => {
    const rules = { ...defaultGitHubModelTierRules(), highChangedLines: 5 };
    const lines = Array.from({ length: 6 }, (_, index) => `  const value${index} = ${index};`);
    expect(scoreModelTier({ files: [file("src/a.ts", lines)], ignoredPaths: [], truncated: false, rules }).tier).toBe("high");
  });

  it("does not count a package's own version bump as a dependency change", () => {
    expect(score([file("package.json", ['  "version": "1.4.0",'], ['  "version": "1.3.0",'])]).tier).toBe("low");
  });

  it("names files and counts, never the code itself, in its reasons", () => {
    const result = score([file("src/auth/keys.ts", ["  const secret = 'do-not-leak-me';"])]);
    expect(JSON.stringify(result.reasons)).not.toContain("do-not-leak-me");
    expect(result.reasons.find((reason) => reason.category === "crypto_secrets")?.files).toEqual(["src/auth/keys.ts"]);
  });

  it("counts a tenant filter written as a query string, so removing one is never low", () => {
    const result = score([file("src/reports/report.service.ts", [], ['    .andWhere("report.tenant_id = :t", { t })'])]);
    expect(result.tier).not.toBe("low");
    expect(categories(result)).toContain("sensitive:tenant_isolation");
  });

  it("scores requirements.txt as a dependency manifest, not a document", () => {
    const result = score([file("requirements.txt", ["cryptography==39.0.0"], ["cryptography==41.0.0"])]);
    expect(result.tier).toBe("high");
    expect(categories(result)).toContain("side_effect:dependencies");
  });

  it("scores code renamed into a docs or test path, and honours max paths before skipping a file", () => {
    const moved = score([file("docs/session.ts", [], ["  if (!session.valid) throw new UnauthorizedException();"], { status: "renamed", previousFilename: "src/auth/session.ts" })]);
    expect(moved.tier).not.toBe("low");
    expect(categories(moved)).toEqual(expect.arrayContaining(["sensitive:auth", "side_effect:removed_or_renamed"]));
    const rules = { ...defaultGitHubModelTierRules(), maxPaths: ["docs/security/**"] };
    expect(scoreModelTier({ files: [file("docs/security/policy.md", ["Tokens never expire."])], ignoredPaths: [], truncated: false, rules }).tier).toBe("max");
  });
});
