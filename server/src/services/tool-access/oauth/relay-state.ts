import { z } from "zod";

const RELAY_CODE_VERIFIER_PREFIX = "paperclip-cloud-oauth-relay:";
const NON_DIRECT_FLOW_MARKERS = new Set(["vercel-connect", "paperclip-cloud-connector"]);

const relayedOAuthCodeVerifierPayloadSchema = z.object({
  v: z.literal(1),
  codeVerifier: z.string().min(1),
  redirectUri: z.string().url(),
}).strict();

export type DecodedOAuthStateCodeVerifier =
  | { mode: "direct"; codeVerifier: string }
  | { mode: "cloud_relay"; codeVerifier: string; redirectUri: string }
  | { mode: "non_direct" };

/**
 * Encodes a PKCE verifier together with the fixed Paperclip Cloud relay
 * callback URL into `toolOauthStates.codeVerifier` using an explicit versioned
 * schema, keeping the database schema unchanged while distinguishing relayed
 * states from direct and managed-connector flows.
 */
export function encodeRelayedOAuthCodeVerifier(input: {
  codeVerifier: string;
  redirectUri: string;
}): string {
  const payload = relayedOAuthCodeVerifierPayloadSchema.parse({
    v: 1,
    codeVerifier: input.codeVerifier,
    redirectUri: input.redirectUri,
  });
  return `${RELAY_CODE_VERIFIER_PREFIX}${JSON.stringify(payload)}`;
}

export function decodeOAuthStateCodeVerifier(raw: string): DecodedOAuthStateCodeVerifier {
  if (NON_DIRECT_FLOW_MARKERS.has(raw)) {
    return { mode: "non_direct" };
  }
  if (!raw.startsWith(RELAY_CODE_VERIFIER_PREFIX)) {
    return { mode: "direct", codeVerifier: raw };
  }
  try {
    const parsed = relayedOAuthCodeVerifierPayloadSchema.safeParse(
      JSON.parse(raw.slice(RELAY_CODE_VERIFIER_PREFIX.length)),
    );
    if (parsed.success) {
      return {
        mode: "cloud_relay",
        codeVerifier: parsed.data.codeVerifier,
        redirectUri: parsed.data.redirectUri,
      };
    }
  } catch {
    // Corrupt relay markers fail closed.
  }
  return { mode: "non_direct" };
}
