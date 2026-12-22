import { createPrivateKey, sign } from "node:crypto";
import type { CloudInstanceEnv } from "./cloud-instance.js";

export function readJsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stripOpenRouterPrefix(model: string): string {
  const trimmed = model.trim();
  return trimmed.startsWith("openrouter/")
    ? trimmed.slice("openrouter/".length).trim()
    : trimmed;
}

/**
 * Pure per-stack Ed25519 request-signing helper for Paperclip Cloud tenant API
 * calls (`x-paperclip-cloud-stack-id`, `x-paperclip-cloud-stack-timestamp`,
 * `x-paperclip-cloud-stack-signature` over
 * `${method}\n${pathname}\n${stackId}\n${timestamp}`).
 *
 * Returns `null` when the stack signing key is absent or invalid (not 32 raw
 * Ed25519 seed bytes) so callers can decide whether to fail closed with an
 * HTTP error or back off silently.
 */
export function buildCloudStackEd25519Headers(
  env: CloudInstanceEnv,
  method: string,
  pathname: string,
  stackId: string,
  nowMs: number = Date.now(),
): Record<string, string> | null {
  try {
    const signPrivateKey = env.PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY?.trim();
    if (!signPrivateKey) return null;
    const raw = Buffer.from(signPrivateKey, "base64url");
    if (raw.length !== 32) return null;
    const timestamp = String(Math.floor(nowMs / 1000));
    const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw]);
    const key = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
    const payload = Buffer.from(`${method}\n${pathname}\n${stackId}\n${timestamp}`, "utf8");
    return {
      accept: "application/json",
      "x-paperclip-cloud-stack-id": stackId,
      "x-paperclip-cloud-stack-timestamp": timestamp,
      "x-paperclip-cloud-stack-signature": sign(null, payload, key).toString("base64url"),
    };
  } catch {
    return null;
  }
}
