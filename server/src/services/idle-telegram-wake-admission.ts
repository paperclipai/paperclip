import { createHash } from "node:crypto";

export type TelegramWakeClaim = {
  generation: string;
  publicId: string;
  fingerprint: string;
};

export interface TelegramWakeAdmission {
  version: 1;
  stackId: string;
  ownerId: string;
  capabilityGeneration: string;
  challenge: string;
  generation: string;
  endpoints: { publicId: string; fingerprint: string }[];
}

const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{43}$/;
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length &&
  Object.keys(value).every((key) => keys.includes(key));

const generation = (value: Omit<TelegramWakeAdmission, "generation">) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        "paperclip-telegram-wake-receipt-v1",
        value.version,
        value.stackId,
        value.ownerId,
        value.capabilityGeneration,
        value.challenge,
        value.endpoints.map((endpoint) => [
          endpoint.publicId,
          endpoint.fingerprint,
        ]),
      ]),
    )
    .digest("hex");

export function telegramWakeFingerprint(input: {
  stackId: string;
  ownerId: string;
  challenge: string;
  publicId: string;
  secretHash: string;
}): string {
  if (
    !digest(input.secretHash) ||
    !digest(input.challenge) ||
    !PUBLIC_ID_RE.test(input.publicId)
  ) {
    throw new Error("Invalid Telegram wake fingerprint input");
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        "paperclip-telegram-wake-v1",
        input.stackId,
        input.ownerId,
        input.challenge,
        input.publicId,
        input.secretHash,
      ]),
    )
    .digest("hex");
}

/** Strict bounded canonical wire contract. Parsing never grants tenant permissions. */
export function parseTelegramWakeAdmission(
  value: unknown,
): TelegramWakeAdmission {
  if (
    !object(value) ||
    !exact(value, [
      "version",
      "stackId",
      "ownerId",
      "capabilityGeneration",
      "challenge",
      "generation",
      "endpoints",
    ]) ||
    value.version !== 1 ||
    typeof value.stackId !== "string" ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(value.stackId) ||
    typeof value.ownerId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      value.ownerId,
    ) ||
    !digest(value.capabilityGeneration) ||
    !digest(value.challenge) ||
    !digest(value.generation) ||
    !Array.isArray(value.endpoints) ||
    value.endpoints.length > 1000
  ) {
    throw new Error("Invalid Telegram wake receipt");
  }
  let previous = "";
  for (const endpoint of value.endpoints) {
    if (
      !object(endpoint) ||
      !exact(endpoint, ["publicId", "fingerprint"]) ||
      typeof endpoint.publicId !== "string" ||
      !PUBLIC_ID_RE.test(endpoint.publicId) ||
      endpoint.publicId <= previous ||
      !digest(endpoint.fingerprint)
    ) {
      throw new Error("Invalid Telegram wake receipt endpoint");
    }
    previous = endpoint.publicId;
  }
  const parsed = value as unknown as TelegramWakeAdmission;
  if (generation(parsed) !== parsed.generation) {
    throw new Error("Telegram wake receipt generation changed");
  }
  return {
    version: 1,
    stackId: parsed.stackId,
    ownerId: parsed.ownerId,
    capabilityGeneration: parsed.capabilityGeneration,
    challenge: parsed.challenge,
    generation: parsed.generation,
    endpoints: parsed.endpoints.map((endpoint) => ({
      publicId: endpoint.publicId,
      fingerprint: endpoint.fingerprint,
    })),
  };
}

export function createTelegramWakeAdmission(
  input: Omit<TelegramWakeAdmission, "version" | "generation">,
): TelegramWakeAdmission {
  const canonical = {
    version: 1 as const,
    ...input,
    endpoints: [...input.endpoints].sort((a, b) =>
      a.publicId < b.publicId ? -1 : a.publicId > b.publicId ? 1 : 0,
    ),
  };
  return parseTelegramWakeAdmission({
    ...canonical,
    generation: generation(canonical),
  });
}

export function authorizeTelegramWakeAdmission(
  receipt: TelegramWakeAdmission,
  input: { stackId: string; publicId: string; token: string },
): TelegramWakeClaim | undefined {
  if (
    receipt.stackId !== input.stackId ||
    !PUBLIC_ID_RE.test(input.publicId) ||
    input.token.length < 1 ||
    input.token.length > 512 ||
    /\s/.test(input.token)
  ) {
    return undefined;
  }
  const secretHash = createHash("sha256").update(input.token).digest("hex");
  const fingerprint = telegramWakeFingerprint({
    stackId: receipt.stackId,
    ownerId: receipt.ownerId,
    challenge: receipt.challenge,
    publicId: input.publicId,
    secretHash,
  });
  return receipt.endpoints.some(
    (endpoint) =>
      endpoint.publicId === input.publicId &&
      endpoint.fingerprint === fingerprint,
  )
    ? { generation: receipt.generation, publicId: input.publicId, fingerprint }
    : undefined;
}

export function matchesTelegramWakeAdmission(
  receipt: TelegramWakeAdmission,
  input: { stackId: string; publicId: string; token: string },
): boolean {
  return authorizeTelegramWakeAdmission(receipt, input) !== undefined;
}
