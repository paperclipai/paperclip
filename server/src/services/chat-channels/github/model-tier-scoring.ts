import {
  defaultGitHubModelTierRules,
  type GitHubModelTierRules,
  type ModelTier,
  type ModelTierReason,
} from "@paperclipai/shared";
import { matchesGitHubReviewPattern } from "../../chat-github-review-policy.js";

export type ScoredPullRequestFile = {
  filename: string;
  previousFilename?: string | null;
  status: string;
  additions: number;
  deletions: number;
  /** GitHub leaves the patch out for very large or binary diffs. */
  patch?: string | null;
};

export type ModelTierScore = {
  tier: ModelTier;
  reasons: ModelTierReason[];
  codeLines: number;
  codeFiles: number;
};

/** codeOnly: matched outside string literals, so labels, messages and translations do not count. */
type LinePattern = { category: string; pattern: RegExp; codeOnly: boolean };
type PathPattern = { category: string; pattern: RegExp };

const TEST_PATH = /(^|\/)(__tests__|__mocks__|tests?|specs?|e2e|fixtures?|testdata)\/|\.(test|spec|e2e-spec|stories)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;
const DOC_PATH = /\.(md|mdx|rst|adoc|txt|png|jpe?g|gif|svg|webp|ico|pdf|woff2?|ttf|eot)$|(^|\/)(docs?|documentation)\//i;
const LOCK_PATH = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|go\.sum|poetry\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock)$/;
const COMMENT_OR_IMPORT_LINE = /^(\/\/|\/\*|\*|#|<!--|import\s|from\s+\S+\s+import\s|(const|let|var)\s+\{?[\w\s,]+\}?\s*=\s*require\()/;

const SENSITIVE_LINES: LinePattern[] = [
  { category: "auth", codeOnly: true, pattern: /\b(authenticat\w*|authoriz\w*|permission\w*|guards?|jwt\w*|bearer|access[_\s-]?tokens?|refresh[_\s-]?tokens?|id[_\s-]?tokens?|password\w*|passkey\w*|webauthn|mfa|otp|totp|sso|saml\w*|oauth\w*|oidc|scim|impersonat\w*|login\w*|logout|sign[_\s-]?(in|up|out)|captcha|session[_\s-]?(tokens?|cookies?|ids?|secrets?))\b/i },
  { category: "crypto_secrets", codeOnly: true, pattern: /\b(encrypt\w*|decrypt\w*|cipher\w*|hmac|private[_\s-]?keys?|public[_\s-]?keys?|signing[_\s-]?keys?|kms|bcrypt|argon2|scrypt|pbkdf2|random[_\s-]?bytes|create[_\s-]?sign|create[_\s-]?verify|jwks?|x509|certificates?|trust[_\s-]?anchors?|spki|pinn(ed|ing)|keychain|secrets?|api[_\s-]?keys?)\b/i },
  // A tenant key counts only where it scopes data: in a query, filter or comparison.
  // Column names usually sit inside query strings (`.andWhere("r.tenant_id = :t")`), so strings count here.
  { category: "tenant_isolation", codeOnly: false, pattern: /(\b(tenant|vendor|account|application)[_-]?ids?\b.*\b(where|andWhere|orWhere|find\w*|filter|query|eq\(|in\()|\b(where|andWhere|orWhere|find\w*|filter|query)\b.*\b(tenant|vendor|account|application)[_-]?ids?\b|\b(tenant|vendor|account|application)[_-]?ids?\s*(===?|!==?)|\bmulti[_-]?tenan\w*)/i },
  { category: "injection", codeOnly: false, pattern: /((?<![.\w])eval\s*\(|\bnew\s+Function\s*\(|\.innerHTML\b|dangerouslySetInnerHTML|\bchild_process\b|(?<![.\w])(exec|execSync|execFile|spawn)\s*\(|\.raw\s*\(|\$queryRaw|\bquery\s*\(\s*`|\bdeserializ\w*|\byaml\.load\b|\bpickle\.loads?\b|\bres\.redirect\b|\bredirect[_-]?(uri|url)\b)/i },
  // Deletes count on data stores only, never on in-memory sets and maps.
  { category: "destructive", codeOnly: false, pattern: /(\bDROP\s+(TABLE|COLUMN|INDEX|DATABASE)\b|\bTRUNCATE\b|\bDELETE\s+FROM\b|\bhardDelete\b|\bdeleteMany\b|\bbulkDelete\b|\b\w*(repo|repository|model|collection|table|db|knex|prisma|dao|manager|queryRunner)\w*\.(delete|remove|softDelete|softRemove|destroy|deleteOne|deleteMany)\s*\()/i },
  { category: "access_control", codeOnly: true, pattern: /(@Public\s*\(|@UseGuards\b|@Roles\b|@Permissions\b|@SkipAuth\b|\ballowAnonymous\b|\bcors\b|content-security-policy|\bcsp\b|\brate[_-]?limit\w*|\bthrottl\w*|\bhelmet\b|\ballow[_-]?list\w*|\bblock[_-]?list\w*)/i },
  { category: "consistency", codeOnly: true, pattern: /(\btransactions?\b|\b(advisory_)?locks?\b|\bmutex\b|\bsemaphore\b|\bFOR\s+UPDATE\b|\bidempoten\w*|\bisolationLevel\b|\batomic\w*)/i },
];

const SENSITIVE_PATHS: PathPattern[] = [
  { category: "auth", pattern: /(^|\/)(auth|authn|authz|authentication|authorization|security|permissions?|rbac|sso|saml|oauth|oidc|scim|mfa|identity|sessions?|guards?)(\/|[._-])/i },
  { category: "crypto_secrets", pattern: /(^|\/)(crypto|encryption|secrets?|keys|kms|certificates?)(\/|[._-])/i },
];

const SIDE_EFFECT_LINES: LinePattern[] = [
  { category: "schema", codeOnly: false, pattern: /(@(Entity|Column|PrimaryColumn|PrimaryGeneratedColumn|ManyToOne|OneToMany|ManyToMany|OneToOne|JoinColumn|Index|Unique)\b|\b(ALTER|CREATE|DROP)\s+(TABLE|INDEX|TYPE|SCHEMA)\b|\bADD\s+COLUMN\b|\b(addColumn|dropColumn|createTable|dropTable|renameColumn)\b)/i },
  { category: "api_contract", codeOnly: true, pattern: /(@(Controller|Get|Post|Put|Patch|Delete|All|Query|Mutation|Resolver|ApiProperty|ApiResponse)\b|\b(router|app)\.(get|post|put|patch|delete|use)\s*\()/ },
  { category: "events", codeOnly: true, pattern: /(\bkafka\w*|\btopics?\b|\.emit\s*\(|\.publish\s*\(|\.subscribe\s*\(|@(EventPattern|MessagePattern|OnEvent|Process|Processor)\b|\bwebhooks?\b|\bqueue\.add\s*\(|\bproducer\b|\bconsumer\b)/i },
  { category: "config_flags", codeOnly: true, pattern: /(\bprocess\.env\.\w+|\bconvict\b|\bfeature[_-]?flags?\b|\bisFeatureEnabled\b|\bgetTreatment\b|\bsplitio\b|\bconfigService\.get\b)/i },
];

const SIDE_EFFECT_PATHS: PathPattern[] = [
  { category: "schema", pattern: /(^|\/)(migrations?|entities)\/|\.sql$|\.entity\.[cm]?[jt]s$|(^|\/)schema\.prisma$/i },
  { category: "api_contract", pattern: /\.controller\.[cm]?[jt]s$|\.dto\.[cm]?[jt]s$|(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$|\.proto$|\.graphqls?$|\.gql$/i },
  { category: "events", pattern: /(^|\/)(events?|consumers?|producers?|webhooks?|queues?)\//i },
  { category: "infra_ci", pattern: /^\.github\/(workflows|actions)\/|(^|\/)Dockerfile[^/]*$|(^|\/)docker-compose[^/]*\.ya?ml$|(^|\/)(helm|charts|k8s|kubernetes|terraform|deploy|deployment|infra)\/|\.tf$|(^|\/)Makefile$|(^|\/)\.(nvmrc|node-version)$/i },
  { category: "config_flags", pattern: /(^|\/)(config|configuration)\/|(^|\/)\.env(\.|$)/i },
];

const DEPENDENCY_MANIFEST = /(^|\/)(package\.json|go\.mod|requirements[^/]*\.txt|pyproject\.toml|pom\.xml|build\.gradle(\.kts)?|Gemfile|Cargo\.toml)$/;
const PACKAGE_JSON_DEPENDENCY_LINE = /^\s*"(?!version")[^"]+"\s*:\s*"[\^~>=<]*(\d|workspace:|npm:|git|https?:|file:|latest)/;
const EXPORTED_NAME = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)/;
const SHARED_CODE_PATH = /(^|\/)(packages|libs?|shared|common|sdk)\//i;
/** Sensitive areas where a mistake is a security or data-loss defect. */
const CRITICAL_SENSITIVE = new Set(["auth", "crypto_secrets", "tenant_isolation", "injection", "access_control", "destructive", "configured_path"]);
/** Side effects that change what other code, services or stored data depend on. */
const CONTRACT_SIDE_EFFECTS = new Set(["schema", "api_contract", "events", "public_exports", "shared_code", "configured_path"]);

type FileRole = "code" | "test" | "doc" | "lock";

function fileRole(path: string): FileRole {
  // requirements.txt is a dependency manifest, not a text document.
  if (DEPENDENCY_MANIFEST.test(path)) return "code";
  if (LOCK_PATH.test(path)) return "lock";
  if (TEST_PATH.test(path)) return "test";
  if (DOC_PATH.test(path)) return "doc";
  return "code";
}

type ChangedLine = { kind: "added" | "removed"; text: string };

function changedLines(patch: string): ChangedLine[] {
  const lines: ChangedLine[] = [];
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("+++") || raw.startsWith("---")) continue;
    if (raw.startsWith("+")) lines.push({ kind: "added", text: raw.slice(1) });
    else if (raw.startsWith("-")) lines.push({ kind: "removed", text: raw.slice(1) });
  }
  return lines;
}

function isReviewableLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && !COMMENT_OR_IMPORT_LINE.test(trimmed);
}

class SignalCollector {
  private readonly signals = new Map<string, { signal: ModelTierReason["signal"]; category: string; lines: number; files: string[] }>();

  add(signal: ModelTierReason["signal"], category: string, file: string, lines = 0) {
    const key = `${signal}:${category}`;
    const entry = this.signals.get(key) ?? { signal, category, lines: 0, files: [] };
    entry.lines += lines;
    if (!entry.files.includes(file)) entry.files.push(file);
    this.signals.set(key, entry);
  }

  categories(signal: ModelTierReason["signal"]): string[] {
    return [...this.signals.values()].filter((entry) => entry.signal === signal).map((entry) => entry.category);
  }

  reasons(): ModelTierReason[] {
    return [...this.signals.values()].map((entry) => ({
      signal: entry.signal,
      category: entry.category,
      detail: describeSignal(entry.signal, entry.category, entry.lines, entry.files.length),
      files: entry.files.slice(0, 10),
    }));
  }
}

function describeSignal(signal: ModelTierReason["signal"], category: string, lines: number, fileCount: number): string {
  const where = `${fileCount} file${fileCount === 1 ? "" : "s"}`;
  if (signal === "path_rule") return `Changes a path listed for the ${category} tier`;
  if (signal === "unverified") return `Changes in ${where} could not be read, so they cannot be shown to be safe`;
  const kind = signal === "sensitive" ? "sensitive" : "side-effect";
  const lineText = lines > 0 ? `${lines} changed line${lines === 1 ? "" : "s"} in ` : "";
  return `${lineText}${where} touch ${kind} area ${category.replace(/_/g, " ")}`;
}

function matchesAny(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesGitHubReviewPattern(path, pattern));
}

const STRING_LITERAL = /(["'`])(?:\\.|(?!\1).)*\1/g;

/** The line as written and with camelCase split into words, so `userPassword` and `mfaEnrolled` match too. */
function lineForms(text: string, codeOnly: boolean): string[] {
  const code = codeOnly ? text.replace(STRING_LITERAL, "\"\"") : text;
  const split = code.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return split === code ? [code] : [code, split];
}

function countMatches(lines: ChangedLine[], { pattern, codeOnly }: LinePattern): number {
  return lines.filter((line) => lineForms(line.text, codeOnly).some((form) => pattern.test(form))).length;
}

/** Exported names the change removes and does not add back: consumers that import them break. */
function removedExports(lines: ChangedLine[]): string[] {
  const names = (kind: ChangedLine["kind"]) => new Set(lines.filter((line) => line.kind === kind).map((line) => EXPORTED_NAME.exec(line.text)?.[1]).filter((name): name is string => !!name));
  const added = names("added");
  return [...names("removed")].filter((name) => !added.has(name));
}

function scoreLines(collector: SignalCollector, path: string, lines: ChangedLine[]) {
  const reviewable = lines.filter((line) => isReviewableLine(line.text));
  for (const linePattern of SENSITIVE_LINES) {
    const matched = countMatches(reviewable, linePattern);
    if (matched > 0) collector.add("sensitive", linePattern.category, path, matched);
  }
  for (const linePattern of SIDE_EFFECT_LINES) {
    const matched = countMatches(reviewable, linePattern);
    if (matched > 0) collector.add("side_effect", linePattern.category, path, matched);
  }
  const removed = removedExports(lines);
  if (removed.length > 0) collector.add("side_effect", SHARED_CODE_PATH.test(path) ? "shared_code" : "public_exports", path, removed.length);
}

function scoreDependencies(collector: SignalCollector, path: string, lines: ChangedLine[]) {
  const isPackageJson = /(^|\/)package\.json$/.test(path);
  const changed = isPackageJson ? lines.filter((line) => PACKAGE_JSON_DEPENDENCY_LINE.test(line.text)).length : lines.length;
  if (changed > 0) collector.add("side_effect", "dependencies", path, changed);
}

/**
 * Scores the changed files of a pull request, or of one push, for the model tier its review starts on.
 * Size alone never decides: what the changed lines touch (sensitive areas) and what they can affect
 * outside the change (side effects) are scored from the lines themselves and from the paths.
 */
export function scoreModelTier(input: {
  files: ScoredPullRequestFile[];
  rules?: GitHubModelTierRules;
  ignoredPaths: string[];
  /** The file list stopped at GitHub's limit, so some changes were not seen. */
  truncated: boolean;
}): ModelTierScore {
  const rules = input.rules ?? defaultGitHubModelTierRules();
  const collector = new SignalCollector();
  let codeLines = 0;
  let codeFiles = 0;
  let maxPathMatched = false;

  for (const file of input.files) {
    const paths = [file.filename, file.previousFilename].filter((path): path is string => typeof path === "string" && path.length > 0);
    if (paths.every((path) => matchesAny(path, input.ignoredPaths))) continue;
    const path = file.filename;
    if (paths.some((candidate) => matchesAny(candidate, rules.maxPaths))) {
      maxPathMatched = true;
      collector.add("path_rule", "max", path);
    }
    // A rename counts as code when either name is code, so moving code into a docs or test path is still scored.
    if (paths.every((candidate) => fileRole(candidate) !== "code")) continue;

    codeFiles += 1;
    codeLines += file.additions + file.deletions;
    if (paths.some((candidate) => matchesAny(candidate, rules.sensitivePaths))) collector.add("sensitive", "configured_path", path);
    if (paths.some((candidate) => matchesAny(candidate, rules.sideEffectPaths))) collector.add("side_effect", "configured_path", path);
    for (const { category, pattern } of SENSITIVE_PATHS) if (paths.some((candidate) => pattern.test(candidate))) collector.add("sensitive", category, path);
    for (const { category, pattern } of SIDE_EFFECT_PATHS) if (paths.some((candidate) => pattern.test(candidate))) collector.add("side_effect", category, path);
    if (file.status === "removed" || file.status === "renamed") collector.add("side_effect", "removed_or_renamed", path);

    const hasChanges = file.additions + file.deletions > 0;
    if (!file.patch) {
      if (hasChanges) collector.add("unverified", "patch_unavailable", path);
      continue;
    }
    const lines = changedLines(file.patch);
    if (DEPENDENCY_MANIFEST.test(path)) scoreDependencies(collector, path, lines);
    scoreLines(collector, path, lines);
  }

  if (input.truncated) collector.add("unverified", "file_list_truncated", "(more files than GitHub lists)");
  const sizeExceeded = codeLines > rules.highChangedLines || codeFiles > rules.highChangedFiles;
  const sizeReason: ModelTierReason[] = sizeExceeded
    ? [{
        signal: "size",
        category: "size",
        detail: `${codeLines} changed code lines in ${codeFiles} files (high from ${rules.highChangedLines + 1} lines or ${rules.highChangedFiles + 1} files)`,
        files: [],
      }]
    : [];

  const sensitive = collector.categories("sensitive");
  const sideEffects = collector.categories("side_effect");
  const unverified = collector.categories("unverified");
  const criticalSensitive = sensitive.some((category) => CRITICAL_SENSITIVE.has(category));
  const contractSideEffect = sideEffects.some((category) => CONTRACT_SIDE_EFFECTS.has(category));
  const tier: ModelTier =
    maxPathMatched || (criticalSensitive && (contractSideEffect || sizeExceeded)) || sideEffects.length >= 3
      ? "max"
      : sensitive.length > 0 || sideEffects.length > 0 || sizeExceeded || unverified.length > 0
        ? "high"
        : "low";
  return { tier, reasons: [...sizeReason, ...collector.reasons()], codeLines, codeFiles };
}
