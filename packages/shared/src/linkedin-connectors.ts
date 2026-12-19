export const LINKEDIN_CONNECTOR_PROFILE_ID = "linkedin.share" as const;
export type LinkedInConnectorProfileId = typeof LINKEDIN_CONNECTOR_PROFILE_ID;

export const LINKEDIN_API_URL = "https://api.linkedin.com";
export const LINKEDIN_AUTHORIZATION_URL = "https://www.linkedin.com/oauth/v2/authorization";
export const LINKEDIN_TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
export const LINKEDIN_CONNECTOR_SCOPES = [
  "openid",
  "profile",
  "email",
  "w_member_social",
] as const;

export function isLinkedInConnectorProfileId(value: string): value is LinkedInConnectorProfileId {
  return value === LINKEDIN_CONNECTOR_PROFILE_ID;
}
