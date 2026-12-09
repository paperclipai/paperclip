import type { companySecrets, companySecretVersions } from "@paperclipai/db";
import { unprocessable } from "../errors.js";

type SecretRow = typeof companySecrets.$inferSelect;

type FreshOAuthSecret = { secret: SecretRow; version: typeof companySecretVersions.$inferSelect | null };
type OAuthSecretFreshener = (secret: SecretRow, options: { refresh: boolean }) => Promise<FreshOAuthSecret>;

let freshener: OAuthSecretFreshener | null = null;

export function registerOAuthSecretFreshener(next: OAuthSecretFreshener | null) {
  freshener = next;
}

export function isOAuthSecretRow(secret: Pick<SecretRow, "providerMetadata">): boolean {
  const metadata = secret.providerMetadata;
  return Boolean(metadata && typeof metadata === "object" && (metadata as Record<string, unknown>).oauthSecret === true);
}

export function guardOAuthSecretMarker(
  existing: Pick<SecretRow, "providerMetadata"> | null,
  providerMetadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (providerMetadata === undefined) return undefined;
  if (existing && isOAuthSecretRow(existing)) return { ...providerMetadata, oauthSecret: true };
  if (providerMetadata && "oauthSecret" in providerMetadata) {
    throw unprocessable("providerMetadata.oauthSecret is set by Paperclip. Create an OAuth secret instead.", {
      code: "oauth_secret_marker_reserved",
    });
  }
  return providerMetadata;
}

export async function ensureFreshOAuthSecret(secret: SecretRow, options: { refresh: boolean }): Promise<FreshOAuthSecret> {
  if (!freshener) {
    throw unprocessable("OAuth secrets cannot be read in this process", { code: "oauth_secret_refresher_unavailable" });
  }
  return freshener(secret, options);
}
