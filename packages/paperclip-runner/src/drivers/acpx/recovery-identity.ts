import { defaultXdgDirectories } from "../preconfigured-home.js";
import { resolveGrokDisableWebSearch } from "./grok-web-search.js";
import { resolveClaudeEffort } from "./claude-effort.js";
import { resolveGrokEffort } from "./grok-effort.js";
import { parseProviderMode } from "../../contracts/provider-mode.js";
import { resolvePiThinkingLevel, type PiThinkingLevel } from "./pi-thinking.js";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import type { NativeAcpxPermissionMode } from "../../contracts/native-execution.js";
import type { AcpxExpectedSessionIdentity } from "./sidecar-protocol.js";
import type { QualifiedAcpxProfile } from "./qualified-profiles.js";
import { harnessStateSessionDirectoryName, resolveHarnessStateDirectory } from "../harness-state-directory.js";

export const ACPX_IDENTITY_RECORD_SCHEMA =
  "paperclip.runner.acpx-identity.v2" as const;

export interface AcpxRecoveryBinding {
  normalizedSessionId: string;
  workspacePath: string;
  workspaceDigest: string;
  runtimeRoot: string;
  harnessStateRoot?: string;
  commandDigest: string;
  profileDigest: string;
  requestedModel: string;
  effectiveModel: string;
  permissionMode: NativeAcpxPermissionMode;
  mode?: string;
  piThinkingLevel?: PiThinkingLevel;
  claudeEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  grokEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  grokDisableWebSearch?: boolean;
  profileSessionKey: string;
}

export class AcpxRecoveryIdentityMismatch extends Error {
  readonly code = "ACPX_PERSISTED_SESSION_IDENTITY_MISMATCH";

  constructor(field: string) {
    super(`ACPX recovery identity does not match the persisted runtime record (${field})`);
  }
}

const sessionIdFields = ["acpxRecordId", "backendSessionId", "agentSessionId"] as const;
type ProviderSessionIds = Pick<AcpxExpectedSessionIdentity, typeof sessionIdFields[number]>;

export function assertAcpxProviderSessionIds(expected: ProviderSessionIds, observed: ProviderSessionIds): void {
  for (const field of sessionIdFields) {
    if (expected[field] !== observed[field]) throw new AcpxRecoveryIdentityMismatch(field);
  }
}

export interface AcpxIdentityRecord {
  schema: typeof ACPX_IDENTITY_RECORD_SCHEMA;
  normalizedSessionId: string;
  acpxRecordId: string;
  backendSessionId: string;
  agentSessionId: string;
  profileDigest: string;
  workspaceDigest: string;
  requestedModel: string;
  effectiveModel: string;
  permissionMode: NativeAcpxPermissionMode;
  mode?: string;
  piThinkingLevel?: PiThinkingLevel;
  claudeEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  grokEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  grokDisableWebSearch?: boolean;
  providerLifetimeFenceCandidates: readonly [number, number, number];
}

// ACPX upgrades carry saved sessions forward: the current ACPX loads the
// session records earlier releases wrote. Session keys and persisted identity
// records first hashed ACPX 0.13.1, so the identity keeps that value and they
// still match after an upgrade.
const SESSION_IDENTITY_ACPX_VERSION = "0.13.1";

// The first binding omits all implicit defaults. Historical keys recorded any
// subset of the three defaults explicitly, in preconfigured home environment order.
function recoveryHomeBindings(home: Readonly<Record<string, string>> | undefined, restoring: boolean) {
  if (!home?.HOME) return [home];
  const defaults = Object.entries(defaultXdgDirectories(home.HOME));
  const base = { ...home };
  for (const [key] of defaults) delete base[key];
  const candidates = [base];
  for (const [key, fallback] of defaults) {
    const value = home[key];
    if (value !== undefined && value !== fallback) {
      for (const candidate of candidates) candidate[key] = value;
    } else if (restoring) {
      candidates.push(...candidates.map(candidate => ({ ...candidate, [key]: fallback })));
    }
  }
  return candidates;
}

export async function createAcpxRecoveryBinding(input: {
  runtimeDirectory: string;
  harnessStateDirectory?: string;
  normalizedSessionId: string;
  workingDirectory: string;
  profile: QualifiedAcpxProfile;
  requestedModel: string;
  permissionMode: NativeAcpxPermissionMode;
  mode?: string;
  piThinkingLevel?: PiThinkingLevel;
  claudeEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  grokEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  grokDisableWebSearch?: boolean;
  providerConfigurationDigest?: string;
  homeBinding?: Readonly<Record<string, string>>;
  expectedRecordId?: string;
  providerPolicy?: { readOnly: boolean; readRoots?: readonly string[]; protectedPaths?: readonly string[] };
}): Promise<AcpxRecoveryBinding> {
  validateIdentity(input.normalizedSessionId, "normalized session");
  const mode = parseProviderMode(input.mode);
  const piThinkingLevel = resolvePiThinkingLevel(input.profile.agent, input.piThinkingLevel);
  const claudeEffort = resolveClaudeEffort(input.profile.agent, input.claudeEffort);
  const grokEffort = resolveGrokEffort(input.profile.agent, input.grokEffort);
  const grokDisableWebSearch = resolveGrokDisableWebSearch(input.profile.agent, input.grokDisableWebSearch);
  if (input.providerPolicy !== undefined && typeof input.providerPolicy.readOnly !== "boolean") throw new Error("ACPX recovery requires a valid task execution policy");
  if (input.requestedModel !== input.profile.qualificationModel) {
    throw new Error("ACPX recovery requested model does not match its admitted profile");
  }
  if (!isDigest(input.profile.commandDigest)) {
    throw new Error("ACPX recovery profile command digest is invalid");
  }
  if (input.providerConfigurationDigest !== undefined && !isDigest(input.providerConfigurationDigest)) throw new Error("Invalid provider configuration digest");
  const workspacePath = await resolveWorkspace(input.workingDirectory);
  const workspaceDigest = digest(workspacePath);
  const runtimeRoot = await resolveAcpxRuntimeRoot(
    input.runtimeDirectory,
    input.normalizedSessionId,
  );
  const harnessStateRoot = input.harnessStateDirectory === undefined
    ? undefined
    : await resolveAcpxHarnessStateRoot(input.harnessStateDirectory, input.normalizedSessionId);
  function keysForHome(homeBinding: typeof input.homeBinding) {
    const profileDigest = digest(
      canonicalJson({
        driverKind: input.profile.driverKind,
        protocolVersion: input.profile.protocolVersion,
        acpxVersion: SESSION_IDENTITY_ACPX_VERSION,
        agent: input.profile.agent,
        agentProfileVersion: input.profile.agentProfileVersion,
        agentServerPackage: input.profile.agentServerPackage,
        agentServerVersion: input.profile.agentServerVersion,
        agentRuntimePackage: input.profile.agentRuntimePackage,
        agentRuntimeVersion: input.profile.agentRuntimeVersion,
        commandDigest: input.profile.commandDigest,
        qualificationModel: input.profile.qualificationModel,
        ...(homeBinding === undefined ? {} : { homeMode: "preconfigured", homeBinding }),
        reportedModelId: input.profile.reportedModelId,
        permissionPolicy: input.profile.permissionPolicy,
        ...(input.providerConfigurationDigest === undefined ? {} : { providerConfigurationDigest: input.providerConfigurationDigest }),
        ...(input.providerPolicy === undefined ? {} : { executionPolicy: {
          readOnly: input.providerPolicy.readOnly,
          readRoots: input.providerPolicy.readRoots ?? [],
          protectedPaths: input.providerPolicy.protectedPaths ?? [],
        } }),
      }),
    );
    const profileSessionKey = digest(
      canonicalJson({
        normalizedSessionId: input.normalizedSessionId,
        workspacePath,
        workspaceDigest,
        requestedModel: input.requestedModel,
        profileDigest,
        permissionMode: input.permissionMode,
        ...(mode ? { mode } : {}),
        ...(piThinkingLevel ? { piThinkingLevel } : {}),
        ...(claudeEffort ? { claudeEffort } : {}),
        ...(grokEffort ? { grokEffort } : {}),
        ...(grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch }),
      }),
    ).replace("sha256:", "paperclip-");
    return { profileDigest, profileSessionKey };
  }
  const [canonical, ...historical] = recoveryHomeBindings(input.homeBinding, input.expectedRecordId !== undefined);
  let keys = keysForHome(canonical);
  if (input.expectedRecordId && keys.profileSessionKey !== input.expectedRecordId) {
    for (const home of historical) {
      const candidate = keysForHome(home);
      if (candidate.profileSessionKey === input.expectedRecordId) {
        keys = candidate;
        break;
      }
    }
  }
  return {
    normalizedSessionId: input.normalizedSessionId,
    workspacePath,
    workspaceDigest,
    runtimeRoot,
    ...(harnessStateRoot === undefined ? {} : { harnessStateRoot }),
    commandDigest: input.profile.commandDigest,
    ...keys,
    requestedModel: input.requestedModel,
    effectiveModel: input.requestedModel,
    permissionMode: input.permissionMode,
    ...(mode ? { mode } : {}),
      ...(piThinkingLevel ? { piThinkingLevel } : {}),
      ...(claudeEffort ? { claudeEffort } : {}),
      ...(grokEffort ? { grokEffort } : {}),
      ...(grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch }),
  };
}

export function createAcpxIdentityRecord(
  expected: AcpxExpectedSessionIdentity,
  binding: AcpxRecoveryBinding,
): AcpxIdentityRecord {
  verifyExpectedAcpxIdentity(expected, binding, null);
  return {
    schema: ACPX_IDENTITY_RECORD_SCHEMA,
    normalizedSessionId: binding.normalizedSessionId,
    acpxRecordId: expected.acpxRecordId,
    backendSessionId: expected.backendSessionId,
    agentSessionId: expected.agentSessionId,
    profileDigest: binding.profileDigest,
    workspaceDigest: binding.workspaceDigest,
    requestedModel: binding.requestedModel,
    effectiveModel: binding.effectiveModel,
    permissionMode: binding.permissionMode,
    ...(binding.mode ? { mode: binding.mode } : {}),
    ...(binding.piThinkingLevel ? { piThinkingLevel: binding.piThinkingLevel } : {}),
    ...(binding.claudeEffort ? { claudeEffort: binding.claudeEffort } : {}),
    ...(binding.grokEffort ? { grokEffort: binding.grokEffort } : {}),
    ...(binding.grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch: binding.grokDisableWebSearch }),
    providerLifetimeFenceCandidates: Object.freeze([
      ...expected.providerLifetimeFenceCandidates,
    ]) as readonly [number, number, number],
  };
}

/** Project the private persisted record into the PRP sidecar wire identity. */
export function acpxProviderSessionIdentity(
  record: AcpxIdentityRecord,
  binding: AcpxRecoveryBinding,
): AcpxExpectedSessionIdentity {
  const identity: AcpxExpectedSessionIdentity = {
    kind: "acpx",
    normalizedSessionId: record.normalizedSessionId,
    acpxRecordId: record.acpxRecordId,
    backendSessionId: record.backendSessionId,
    agentSessionId: record.agentSessionId,
    // The PRP provider contract historically names this field
    // `profileDigest`, but it attests the qualified executable digest. Keep
    // the broader immutable-profile digest private in the persisted record.
    profileDigest: binding.commandDigest,
    workspaceDigest: record.workspaceDigest,
    requestedModel: record.requestedModel,
    effectiveModel: record.effectiveModel,
    permissionMode: record.permissionMode,
    ...(record.mode ? { mode: record.mode } : {}),
    ...(record.piThinkingLevel ? { piThinkingLevel: record.piThinkingLevel } : {}),
    ...(record.claudeEffort ? { claudeEffort: record.claudeEffort } : {}),
    ...(record.grokEffort ? { grokEffort: record.grokEffort } : {}),
    ...(record.grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch: record.grokDisableWebSearch }),
    providerLifetimeFenceCandidates: record.providerLifetimeFenceCandidates,
  };
  verifyExpectedAcpxIdentity(identity, binding, record);
  return identity;
}

/**
 * Verify both the controller-provided identity and a persisted runtime record.
 * Only the complete v2 record is recoverable. Draft schema-less and
 * command-digest records cannot prove every immutable session binding, so
 * callers must fail closed and start a fresh provider session for them.
 */
export function verifyExpectedAcpxIdentity(
  expected: AcpxExpectedSessionIdentity,
  binding: AcpxRecoveryBinding,
  persisted: unknown,
): void {
  validateExpected(expected);
  if (
    expected.normalizedSessionId !== binding.normalizedSessionId ||
    expected.profileDigest !== binding.commandDigest ||
    expected.workspaceDigest !== binding.workspaceDigest ||
    expected.requestedModel !== binding.requestedModel ||
    expected.effectiveModel !== binding.effectiveModel ||
    expected.permissionMode !== binding.permissionMode ||
    expected.mode !== binding.mode ||
    expected.piThinkingLevel !== binding.piThinkingLevel ||
    expected.claudeEffort !== binding.claudeEffort ||
    expected.grokEffort !== binding.grokEffort || expected.grokDisableWebSearch !== binding.grokDisableWebSearch
  ) {
    throw new AcpxRecoveryIdentityMismatch("immutable session configuration");
  }
  if (persisted === null) return;

  const record = parsePersistedRecord(persisted);
  assertAcpxProviderLifetimeFence(expected.providerLifetimeFenceCandidates, record.providerLifetimeFenceCandidates);
  assertAcpxProviderSessionIds(expected, record);
  if (
    record.normalizedSessionId !== binding.normalizedSessionId ||
    record.profileDigest !== binding.profileDigest ||
    record.workspaceDigest !== binding.workspaceDigest ||
    record.requestedModel !== binding.requestedModel ||
    record.effectiveModel !== binding.effectiveModel ||
    record.permissionMode !== binding.permissionMode ||
    record.mode !== binding.mode ||
    record.piThinkingLevel !== binding.piThinkingLevel ||
    record.claudeEffort !== binding.claudeEffort ||
    record.grokEffort !== binding.grokEffort || record.grokDisableWebSearch !== binding.grokDisableWebSearch
  ) {
    throw new AcpxRecoveryIdentityMismatch("session configuration");
  }
}

function parsePersistedRecord(value: unknown): AcpxIdentityRecord {
  const record = object(value);
  rejectUnknownKeys(record, [
    "schema",
    "normalizedSessionId",
    "acpxRecordId",
    "backendSessionId",
    "agentSessionId",
    "profileDigest",
    "workspaceDigest",
    "requestedModel",
    "effectiveModel",
    "permissionMode",
    "mode",
    "piThinkingLevel",
    "claudeEffort", "grokEffort", "grokDisableWebSearch",
    "providerLifetimeFenceCandidates",
  ]);
  return validatedRecord(record);
}

function validatedRecord(value: Record<string, unknown>): AcpxIdentityRecord {
  if (value.schema !== ACPX_IDENTITY_RECORD_SCHEMA) {
    throw new Error("Unsupported ACPX identity record schema");
  }
  for (const field of [
    "normalizedSessionId",
    "acpxRecordId",
    "backendSessionId",
    "agentSessionId",
    "requestedModel",
    "effectiveModel",
  ] as const) {
    validateIdentity(value[field], field);
  }
  for (const field of ["profileDigest", "workspaceDigest"] as const) {
    if (!isDigest(value[field]))
      throw new Error(`ACPX identity ${field} is invalid`);
  }
  if (!isPermissionMode(value.permissionMode)) {
    throw new Error("ACPX identity permission mode is invalid");
  }
  if (value.mode !== undefined) parseProviderMode(value.mode);
  resolveClaudeEffort("claude", value.claudeEffort);
  resolveGrokEffort("grok", value.grokEffort);
  resolveGrokDisableWebSearch("grok", value.grokDisableWebSearch);
  if (value.piThinkingLevel !== undefined) resolvePiThinkingLevel("pi", value.piThinkingLevel);
  validateFenceCandidates(value.providerLifetimeFenceCandidates);
  return value as unknown as AcpxIdentityRecord;
}

function validateExpected(expected: AcpxExpectedSessionIdentity): void {
  if (expected.kind !== "acpx") throw new Error("Expected ACPX identity kind");
  for (const value of [
    expected.normalizedSessionId,
    expected.acpxRecordId,
    expected.backendSessionId,
    expected.agentSessionId,
    expected.requestedModel,
    expected.effectiveModel,
  ]) {
    validateIdentity(value, "expected ACPX");
  }
  if (
    !isDigest(expected.profileDigest) ||
    !isDigest(expected.workspaceDigest)
  ) {
    throw new Error("Expected ACPX identity digest is invalid");
  }
  if (
    expected.permissionMode !== undefined &&
    !isPermissionMode(expected.permissionMode)
  ) {
    throw new Error("Expected ACPX permission mode is invalid");
  }
  if (expected.mode !== undefined) parseProviderMode(expected.mode);
  resolveClaudeEffort("claude", expected.claudeEffort);
  resolveGrokEffort("grok", expected.grokEffort);
  resolveGrokDisableWebSearch("grok", expected.grokDisableWebSearch);
  if (expected.piThinkingLevel !== undefined) resolvePiThinkingLevel("pi", expected.piThinkingLevel);
  validateFenceCandidates(expected.providerLifetimeFenceCandidates);
}

function validateFenceCandidates(
  value: unknown,
): asserts value is readonly [number, number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    value.some(
      (port) => !Number.isSafeInteger(port) || port < 49_152 || port > 65_535,
    ) ||
    new Set(value).size !== 3
  ) {
    throw new Error("ACPX provider lifetime fence candidates are invalid");
  }
}

export function assertAcpxProviderLifetimeFence(
  expected: readonly [number, number, number],
  observed: readonly [number, number, number],
): void {
  if (!expected.every((port, index) => port === observed[index])) {
    throw new AcpxRecoveryIdentityMismatch("providerLifetimeFenceCandidates");
  }
}

async function resolveWorkspace(value: string): Promise<string> {
  if (!value.trim()) throw new Error("ACPX working directory is required");
  const workspacePath = await realpath(value);
  const metadata = await stat(workspacePath);
  if (!metadata.isDirectory() || workspacePath === dirname(workspacePath)) {
    throw new Error("ACPX working directory must be a non-root directory");
  }
  return workspacePath;
}

export async function resolveAcpxRuntimeRoot(
  runtimeDirectory: string,
  sessionId: string,
): Promise<string> {
  if (!runtimeDirectory.trim())
    throw new Error("ACPX runtime directory is required");
  const root = await realpath(runtimeDirectory);
  const metadata = await stat(root);
  if (!metadata.isDirectory())
    throw new Error("ACPX runtime directory must be a directory");
  if (root === dirname(root))
    throw new Error("ACPX runtime directory must not be a filesystem root");
  return join(
    resolve(root),
    "acpx",
    acpxRuntimeSessionDirectoryName(sessionId),
  );
}

export async function resolveAcpxHarnessStateRoot(
  harnessStateDirectory: string,
  sessionId: string,
): Promise<string> {
  return join(
    await resolveHarnessStateDirectory(harnessStateDirectory),
    "acpx",
    acpxRuntimeSessionDirectoryName(sessionId),
  );
}

/**
 * Return the stable, filesystem-safe directory name used for one normalized
 * ACPX session below the runtime's `acpx` namespace.
 */
export function acpxRuntimeSessionDirectoryName(sessionId: string): string {
  return harnessStateSessionDirectoryName(sessionId);
}

function validateIdentity(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 240 ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(`${label} identity is missing or invalid`);
  }
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}

function isPermissionMode(value: unknown): value is NativeAcpxPermissionMode {
  return (
    typeof value === "string" &&
    ["approve-all", "approve-paperclip", "approve-reads", "deny-all"].includes(value)
  );
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const names = new Set(allowed);
  if (Object.keys(value).some((key) => !names.has(key))) {
    throw new Error("ACPX identity record contains an unknown field");
  }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("ACPX identity record must be an object");
  }
  return value as Record<string, unknown>;
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function canonicalJson(value: Record<string, unknown>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(value).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    ),
  );
}
