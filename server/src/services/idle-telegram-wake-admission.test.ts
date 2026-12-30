import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  authorizeTelegramWakeAdmission,
  createTelegramWakeAdmission,
  matchesTelegramWakeAdmission,
  parseTelegramWakeAdmission,
  telegramWakeFingerprint,
} from "./idle-telegram-wake-admission.js";

const STACK_ID = "stack_test_123";
const OWNER_ID = "11111111-2222-4333-8444-555555555555";
const CAP_GEN = "a".repeat(64);
const CHALLENGE = "b".repeat(64);
const PUBLIC_ID_A = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PUBLIC_ID_B = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const SECRET_A = "tg_secret_token_alpha_123456";
const SECRET_B = "tg_secret_token_beta_789012";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("idle-telegram-wake-admission", () => {
  it("creates, parses, and authorizes a canonical Telegram wake receipt", () => {
    const receipt = createTelegramWakeAdmission({
      stackId: STACK_ID,
      ownerId: OWNER_ID,
      capabilityGeneration: CAP_GEN,
      challenge: CHALLENGE,
      endpoints: [
        {
          publicId: PUBLIC_ID_B,
          fingerprint: telegramWakeFingerprint({
            stackId: STACK_ID,
            ownerId: OWNER_ID,
            challenge: CHALLENGE,
            publicId: PUBLIC_ID_B,
            secretHash: sha256(SECRET_B),
          }),
        },
        {
          publicId: PUBLIC_ID_A,
          fingerprint: telegramWakeFingerprint({
            stackId: STACK_ID,
            ownerId: OWNER_ID,
            challenge: CHALLENGE,
            publicId: PUBLIC_ID_A,
            secretHash: sha256(SECRET_A),
          }),
        },
      ],
    });

    expect(receipt.endpoints.map((e) => e.publicId)).toEqual([PUBLIC_ID_A, PUBLIC_ID_B]);
    expect(parseTelegramWakeAdmission(receipt)).toEqual(receipt);

    const claim = authorizeTelegramWakeAdmission(receipt, {
      stackId: STACK_ID,
      publicId: PUBLIC_ID_A,
      token: SECRET_A,
    });
    expect(claim).toEqual({
      generation: receipt.generation,
      publicId: PUBLIC_ID_A,
      fingerprint: receipt.endpoints[0]!.fingerprint,
    });
    expect(
      matchesTelegramWakeAdmission(receipt, {
        stackId: STACK_ID,
        publicId: PUBLIC_ID_B,
        token: SECRET_B,
      }),
    ).toBe(true);
  });

  it("rejects mismatched secret, publicId, stackId, whitespace, or oversized tokens", () => {
    const receipt = createTelegramWakeAdmission({
      stackId: STACK_ID,
      ownerId: OWNER_ID,
      capabilityGeneration: CAP_GEN,
      challenge: CHALLENGE,
      endpoints: [
        {
          publicId: PUBLIC_ID_A,
          fingerprint: telegramWakeFingerprint({
            stackId: STACK_ID,
            ownerId: OWNER_ID,
            challenge: CHALLENGE,
            publicId: PUBLIC_ID_A,
            secretHash: sha256(SECRET_A),
          }),
        },
      ],
    });

    expect(matchesTelegramWakeAdmission(receipt, { stackId: STACK_ID, publicId: PUBLIC_ID_A, token: "wrong" })).toBe(false);
    expect(matchesTelegramWakeAdmission(receipt, { stackId: STACK_ID, publicId: PUBLIC_ID_B, token: SECRET_A })).toBe(false);
    expect(matchesTelegramWakeAdmission(receipt, { stackId: "other_stack", publicId: PUBLIC_ID_A, token: SECRET_A })).toBe(false);
    expect(matchesTelegramWakeAdmission(receipt, { stackId: STACK_ID, publicId: PUBLIC_ID_A, token: "" })).toBe(false);
    expect(matchesTelegramWakeAdmission(receipt, { stackId: STACK_ID, publicId: PUBLIC_ID_A, token: `${SECRET_A} ` })).toBe(false);
    expect(matchesTelegramWakeAdmission(receipt, { stackId: STACK_ID, publicId: PUBLIC_ID_A, token: "x".repeat(513) })).toBe(false);
  });

  it("rejects tampered generation, duplicate/unsorted publicIds, invalid publicId format, and extra keys", () => {
    const receipt = createTelegramWakeAdmission({
      stackId: STACK_ID,
      ownerId: OWNER_ID,
      capabilityGeneration: CAP_GEN,
      challenge: CHALLENGE,
      endpoints: [
        {
          publicId: PUBLIC_ID_A,
          fingerprint: telegramWakeFingerprint({
            stackId: STACK_ID,
            ownerId: OWNER_ID,
            challenge: CHALLENGE,
            publicId: PUBLIC_ID_A,
            secretHash: sha256(SECRET_A),
          }),
        },
      ],
    });

    expect(() => parseTelegramWakeAdmission({ ...receipt, generation: "0".repeat(64) })).toThrow(
      /generation changed/i,
    );
    expect(() => parseTelegramWakeAdmission({ ...receipt, extra: true })).toThrow(
      /Invalid Telegram wake receipt/i,
    );
    expect(() =>
      parseTelegramWakeAdmission({
        ...receipt,
        endpoints: [receipt.endpoints[0]!, receipt.endpoints[0]!],
      }),
    ).toThrow(/Invalid Telegram wake receipt endpoint/i);
    expect(() =>
      parseTelegramWakeAdmission({
        ...receipt,
        endpoints: [{ publicId: "too-short", fingerprint: receipt.endpoints[0]!.fingerprint }],
      }),
    ).toThrow(/Invalid Telegram wake receipt endpoint/i);
  });
});
