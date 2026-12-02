import { generateKeyPairSync } from "node:crypto";

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isGatewayDeviceAuthDisabled(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on";
}

function generateEd25519PrivateKeyPem(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

export function ensureGatewayDeviceKey(
  adapterType: string | null | undefined,
  adapterConfig: Record<string, unknown>,
): Record<string, unknown> {
  if (adapterType !== "openclaw_gateway") return adapterConfig;
  if (isGatewayDeviceAuthDisabled(adapterConfig.disableDeviceAuth)) return adapterConfig;
  if (asNonEmptyString(adapterConfig.devicePrivateKeyPem)) return adapterConfig;
  return { ...adapterConfig, devicePrivateKeyPem: generateEd25519PrivateKeyPem() };
}

export function preserveExistingGatewayDeviceKey(
  adapterType: string | null | undefined,
  adapterConfig: Record<string, unknown>,
  existingAgent: { adapterType?: string | null; adapterConfig?: unknown } | null | undefined,
): Record<string, unknown> {
  if (adapterType !== "openclaw_gateway") return adapterConfig;
  if (existingAgent?.adapterType !== "openclaw_gateway") return adapterConfig;
  if (isGatewayDeviceAuthDisabled(adapterConfig.disableDeviceAuth)) return adapterConfig;
  if (asNonEmptyString(adapterConfig.devicePrivateKeyPem)) return adapterConfig;
  const existingConfig = existingAgent.adapterConfig;
  if (typeof existingConfig !== "object" || existingConfig === null || Array.isArray(existingConfig)) {
    return adapterConfig;
  }
  const existingKey = asNonEmptyString((existingConfig as Record<string, unknown>).devicePrivateKeyPem);
  if (!existingKey) return adapterConfig;
  return { ...adapterConfig, devicePrivateKeyPem: existingKey };
}
