import type { AiConnectionUsage, AiConnectionUsageLimit } from "@paperclipai/shared";
import {
  AntigravityRuntimeUnavailableError,
  AntigravityUsageError,
  readAntigravityUsage,
  type ReadAntigravityUsageOptions,
} from "../vendor/paperclip-runner/index.js";

type Observation = Pick<AiConnectionUsage, "source" | "planType" | "limits" | "overage">;
type ObjectValue = Record<string, unknown>;

export type AntigravityUsageRunner = (
  credential: string,
  options?: ReadAntigravityUsageOptions,
) => Promise<Record<string, unknown>>;

export class AntigravityUsageProbeError extends Error {
  constructor(readonly code: NonNullable<AiConnectionUsage["errorCode"]>) {
    super(code);
    this.name = "AntigravityUsageProbeError";
  }
}

const asObject = (value: unknown): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as ObjectValue) : {};

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const asFraction = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

const asNonNegativeNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

const roundPercent = (value: number): number => Math.round(value * 1e6) / 1e6;

function parseIsoTimestamp(value: unknown): string | null {
  const raw = asString(value);
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseWindowCadence(value: unknown): {
  windowDurationSeconds: number | null;
  resetInterval: string | null;
} {
  const raw = asString(value);
  if (!raw) return { windowDurationSeconds: null, resetInterval: null };
  const normalized = raw.toLowerCase();
  if (normalized === "weekly" || normalized === "7d") {
    return { windowDurationSeconds: 604800, resetInterval: "weekly" };
  }
  if (normalized === "daily" || normalized === "1d") {
    return { windowDurationSeconds: 86400, resetInterval: "daily" };
  }
  const hoursMatch = normalized.match(/^(\d+(?:\.\d+)?)h$/);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    if (Number.isFinite(hours) && hours > 0) {
      return { windowDurationSeconds: Math.round(hours * 3600), resetInterval: null };
    }
  }
  return { windowDurationSeconds: null, resetInterval: raw };
}

function slugPart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "group";
}

function buildBucketLabel(groupName: string | null, bucketName: string | null, windowLabel: string | null, fallbackId: string): string {
  if (groupName && bucketName) {
    return bucketName.toLowerCase().includes(groupName.toLowerCase()) ? bucketName : `${groupName} · ${bucketName}`;
  }
  if (groupName && windowLabel) return `${groupName} · ${windowLabel}`;
  return bucketName ?? groupName ?? fallbackId;
}

export function parseAntigravityUsageReport(body: unknown): Observation {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new AntigravityUsageProbeError("invalid_response");
  }
  const root = body as ObjectValue;
  const status = asString(root.status);
  if (status && status.toUpperCase() !== "SUCCESS") {
    throw new AntigravityUsageProbeError("invalid_response");
  }
  const command = asObject(root.command);
  const commandName = asString(command.name);
  if (commandName && commandName.toLowerCase() !== "usage") {
    throw new AntigravityUsageProbeError("invalid_response");
  }
  const data = asObject(command.data);
  if (!Array.isArray(data.groups)) {
    throw new AntigravityUsageProbeError("invalid_response");
  }

  const limits: AiConnectionUsageLimit[] = [];
  const seenIds = new Set<string>();

  data.groups.forEach((rawGroup, groupIndex) => {
    const group = asObject(rawGroup);
    const groupName = asString(group.name);
    if (!Array.isArray(group.buckets) || group.buckets.length === 0) return;

    group.buckets.forEach((rawBucket, bucketIndex) => {
      const bucket = asObject(rawBucket);
      const hasRawFraction = bucket.remaining_fraction !== undefined && bucket.remaining_fraction !== null;
      const remainingFraction = asFraction(bucket.remaining_fraction);
      if (hasRawFraction && remainingFraction === null) {
        throw new AntigravityUsageProbeError("invalid_response");
      }
      const hasRawAmount = bucket.remaining_amount !== undefined && bucket.remaining_amount !== null;
      const remainingAmount = asNonNegativeNumber(bucket.remaining_amount);
      if (hasRawAmount && remainingAmount === null) {
        throw new AntigravityUsageProbeError("invalid_response");
      }
      const resetsAt = parseIsoTimestamp(bucket.reset_time);
      if (remainingFraction === null && remainingAmount === null && resetsAt === null) return;

      const windowLabel = asString(bucket.window);
      const { windowDurationSeconds, resetInterval } = parseWindowCadence(windowLabel);
      const baseId =
        asString(bucket.id) ??
        `${groupName ? slugPart(groupName) : `group_${groupIndex}`}.${windowLabel ? slugPart(windowLabel) : `bucket_${bucketIndex}`}`;
      let id = baseId;
      let suffix = 1;
      while (seenIds.has(id)) {
        id = `${baseId}.${suffix}`;
        suffix += 1;
      }
      seenIds.add(id);

      const usedPercent = remainingFraction === null ? null : roundPercent((1 - remainingFraction) * 100);
      const remainingPercent = remainingFraction === null ? null : roundPercent(remainingFraction * 100);
      const unit =
        remainingAmount !== null
          ? asString(bucket.unit)
          : remainingFraction !== null
            ? "percent"
            : null;
      const limitReached =
        remainingFraction !== null
          ? remainingFraction <= 0
          : remainingAmount !== null
            ? remainingAmount <= 0
            : null;

      limits.push({
        id,
        label: buildBucketLabel(groupName, asString(bucket.name), windowLabel, id),
        scope: groupName,
        windowDurationSeconds,
        ...(resetInterval ? { resetInterval } : {}),
        resetsAt,
        usedPercent,
        remainingPercent,
        used: null,
        limit: null,
        remaining: remainingAmount,
        unit,
        limitReached,
        allowed: null,
      });
    });
  });

  if (!limits.some(entry => entry.usedPercent !== null || entry.remaining !== null || entry.limitReached !== null)) {
    throw new AntigravityUsageProbeError("invalid_response");
  }

  return {
    source: "antigravity_cli_usage",
    planType: asString(data.plan_type) ?? asString(data.plan) ?? asString(data.tier),
    limits,
    overage: null,
  };
}

export async function probeAntigravityConnectionUsage(
  credential: string,
  options: { runUsage?: AntigravityUsageRunner } = {},
): Promise<Observation> {
  const runner = options.runUsage ?? readAntigravityUsage;
  let report: unknown;
  try {
    report = await runner(credential);
  } catch (error) {
    if (error instanceof AntigravityUsageProbeError) throw error;
    if (error instanceof AntigravityUsageError) throw new AntigravityUsageProbeError(error.code);
    if (error instanceof AntigravityRuntimeUnavailableError) {
      throw new AntigravityUsageProbeError("provider_unavailable");
    }
    throw new AntigravityUsageProbeError("provider_unavailable");
  }
  return parseAntigravityUsageReport(report);
}
