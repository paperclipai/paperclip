import { boolean, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

export const secretOauthGrants = pgTable(
  "secret_oauth_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    secretId: uuid("secret_id").notNull().references(() => companySecrets.id, { onDelete: "cascade" }),
    authorizationUrl: text("authorization_url").notNull(),
    tokenUrl: text("token_url").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretSecretId: uuid("client_secret_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    refreshTokenSecretId: uuid("refresh_token_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    usePkce: boolean("use_pkce").notNull().default(true),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    grantedScopes: jsonb("granted_scopes").$type<string[]>(),
    authorizationParams: jsonb("authorization_params").$type<Record<string, string>>(),
    status: text("status").notNull().default("pending"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    lastRefreshedAt: timestamp("last_refreshed_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    refreshLeaseId: text("refresh_lease_id"),
    refreshLeaseExpiresAt: timestamp("refresh_lease_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("secret_oauth_grants_secret_uq").on(table.secretId),
    index("secret_oauth_grants_company_idx").on(table.companyId),
  ],
);

export const secretOauthStates = pgTable(
  "secret_oauth_states",
  {
    state: text("state").primaryKey(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    grantId: uuid("grant_id").notNull().references(() => secretOauthGrants.id, { onDelete: "cascade" }),
    codeVerifier: text("code_verifier").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    createdBySessionId: text("created_by_session_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("secret_oauth_states_grant_idx").on(table.grantId),
    index("secret_oauth_states_expires_at_idx").on(table.expiresAt),
  ],
);
