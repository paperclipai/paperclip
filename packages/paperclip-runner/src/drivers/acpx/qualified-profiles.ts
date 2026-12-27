import { ACPX_DRIVER_KIND, ACPX_DRIVER_PROTOCOL_VERSION, QUALIFIED_ACPX_VERSION, QUALIFIED_ACPX_PROFILE_DATA } from "./generated-profiles.js";
export { ACPX_DRIVER_KIND, ACPX_DRIVER_PROTOCOL_VERSION, QUALIFIED_ACPX_VERSION } from "./generated-profiles.js";

import type { NativeAcpxAgent, NativeAcpxProfileSnapshot } from "../../contracts/native-execution.js";

export type QualifiedAcpxAgent = NativeAcpxAgent;

export interface AcpxReleaseProfile {
  readonly driverKind: typeof ACPX_DRIVER_KIND;
  readonly protocolVersion: typeof ACPX_DRIVER_PROTOCOL_VERSION;
  readonly acpxVersion: typeof QUALIFIED_ACPX_VERSION;
  readonly agent: QualifiedAcpxAgent;
  readonly agentProfileVersion: NativeAcpxProfileSnapshot["agentProfileVersion"];
  readonly qualificationStatus?: "pending";
  /** Wire identity: an npm package name or a runner-owned builtin: identifier. */
  readonly agentServerPackage: string;
  readonly agentServerVersion: string;
  readonly agentRuntimePackage: string | null;
  readonly agentRuntimeVersion: string | null;
  readonly commandDigest: string;
  readonly permissionPolicy: "interactive";
}

export interface QualifiedAcpxProfile extends AcpxReleaseProfile {
  /** Caller-selected model; the legacy serialized name preserves recovery identity. */
  readonly qualificationModel: string;
  /** Exact model ID sent to ACP; catalogs are suggestions, not an allowlist. */
  readonly reportedModelId: string;
}

/**
 * Digests bind the closed profile declaration (package, version, runtime and
 * executable), not a caller-controlled executable. The environment probe separately
 * verifies the resolved package files before a billable prompt is admitted.
 */
export const QUALIFIED_ACPX_PROFILES: Readonly<
  Record<QualifiedAcpxAgent, AcpxReleaseProfile>
> = deepFreeze(QUALIFIED_ACPX_PROFILE_DATA);

/** Release admission uses canonical build metadata, never a caller's snapshot. */
export function assertAcpxProfileReleased(agent: QualifiedAcpxAgent): void {
  if (QUALIFIED_ACPX_PROFILES[agent].qualificationStatus === "pending") {
    throw Object.assign(new Error(`ACPX ${agent} qualification is pending; this build cannot launch the provider.`),
      { code: "ACPX_PROFILE_QUALIFICATION_PENDING", retryable: false });
  }
}

export function resolveQualifiedAcpxProfile(
  agent: QualifiedAcpxAgent,
  requestedModel: string,
): QualifiedAcpxProfile {
  const profile = QUALIFIED_ACPX_PROFILES[agent];
  if (!requestedModel.trim()) throw new Error("ACPX model must not be empty");
  if (agent === "copilot" && ["auto", "default"].includes(requestedModel.trim().toLowerCase())) throw new Error("Copilot requires an explicit model ID");
  return { ...structuredClone(profile), qualificationModel: requestedModel, reportedModelId: requestedModel };
}

const HOST_PARKABLE_ACPX_AGENTS: ReadonlySet<QualifiedAcpxAgent> = new Set(["codex", "claude", "antigravity", "grok"]);

export type AcpxHostParkingProfileInput = Pick<
  NativeAcpxProfileSnapshot,
  | "driverKind"
  | "acpxVersion"
  | "agentServerPackage"
  | "agentServerVersion"
  | "agentRuntimePackage"
  | "agentRuntimeVersion"
  | "commandDigest"
>;

/**
 * Whether an ACPX agent and optional profile snapshot satisfy `paperclip-runnerd`'s
 * `AcpxSessionDescriptor::supports_host_parking` check against the generated
 * `QUALIFIED_ACPX_PROFILES` release manifest.
 */
export function acpxProfileSupportsHostParking(
  agent: string,
  profile?: AcpxHostParkingProfileInput | null,
): boolean {
  if (!Object.hasOwn(QUALIFIED_ACPX_PROFILES, agent)) return false;
  const qualifiedAgent = agent as QualifiedAcpxAgent;
  if (!HOST_PARKABLE_ACPX_AGENTS.has(qualifiedAgent)) return false;
  const expected = QUALIFIED_ACPX_PROFILES[qualifiedAgent];
  if (expected.qualificationStatus === "pending") return false;
  if (!profile) return true;
  return (
    profile.driverKind === expected.driverKind &&
    profile.acpxVersion === expected.acpxVersion &&
    profile.agentServerPackage === expected.agentServerPackage &&
    profile.agentServerVersion === expected.agentServerVersion &&
    profile.agentRuntimePackage === expected.agentRuntimePackage &&
    profile.agentRuntimeVersion === expected.agentRuntimeVersion &&
    profile.commandDigest === expected.commandDigest
  );
}

/**
 * Whether `paperclip-runnerd` supports `HostRequest::Park` / `HostRequest::Claim`
 * (`release` / `resume`) for a native execution provider and driver kind.
 */
export function runnerProviderSupportsHostParking(input: {
  provider: {
    kind: string;
    agent?: string;
    profile?: AcpxHostParkingProfileInput | null;
  };
  driverKind?: string | null;
}): boolean {
  if (input.provider.kind === "codex") {
    return input.driverKind === undefined || input.driverKind === null || input.driverKind === "codex_app_server";
  }
  if (input.provider.kind === "opencode") {
    return input.driverKind === undefined || input.driverKind === null || input.driverKind === "opencode_server";
  }
  if (input.provider.kind === "acpx" && typeof input.provider.agent === "string") {
    return (
      (input.driverKind === undefined || input.driverKind === null || input.driverKind === ACPX_DRIVER_KIND) &&
      acpxProfileSupportsHostParking(input.provider.agent, input.provider.profile)
    );
  }
  return false;
}

export function runnerHarnessSupportsHostParking(harness: string): boolean {
  if (harness === "codex" || harness === "opencode") return true;
  return acpxProfileSupportsHostParking(harness);
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value))
    return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
