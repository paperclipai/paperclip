import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { conflict, forbidden, unprocessable } from "../errors.js";
import { createLocalEncryptedCipher } from "../secrets/local-encrypted-provider.js";

export const gitlabOrigin = "https://gitlab.com";
export const gitlabOAuthCallback = "/companies/gitlab-oauth/callback";
const scopes = ["read_api", "read_repository"];
const pendingLifetimeMs = 10 * 60_000;

export function gitlabOAuthConfig(root: string) {
  const clientId = process.env.PAPERCLIP_GITLAB_OAUTH_CLIENT_ID?.trim();
  const redirect = process.env.PAPERCLIP_GITLAB_OAUTH_REDIRECT_URI;
  if (!clientId || !redirect) return null;
  const url = URL.parse(redirect);
  const loopback = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (!loopback && url.protocol !== "https:") || url.username || url.password
    || url.pathname !== "/api" + gitlabOAuthCallback || url.search || url.hash) return null;
  return { clientId, redirectUri: url.href, directory: path.join(root, ".oauth") };
}

type Config = NonNullable<ReturnType<typeof gitlabOAuthConfig>>;
type Owner = { companyId: string; userId: string };
type Pending = Owner & { verifier: string; binding: string; expiresAt: number };
const grantSchema = z.object({
  binding: z.string(),
  accessToken: z.string().min(1).regex(/^\S+$/),
  refreshToken: z.string().min(1).regex(/^\S+$/),
  expiresAt: z.number().finite(),
});
type Grant = z.infer<typeof grantSchema>;
const tokenResponse = z.object({
  token_type: z.string().regex(/^bearer$/i),
  access_token: z.string().min(1).regex(/^\S+$/),
  refresh_token: z.string().min(1).regex(/^\S+$/),
  expires_in: z.number().positive().finite(),
  scope: z.string(),
});

function bindingFor(config: Config, owner: Owner) {
  return createHash("sha256").update(JSON.stringify([
    owner.companyId, owner.userId, config.clientId, config.redirectUri,
  ])).digest("hex");
}

function grantFile(config: Config, binding: string) {
  return path.join(config.directory, binding + ".json");
}

async function readGrant(config: Config, binding: string) {
  const material = await readFile(grantFile(config, binding), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (material === null) return null;
  const grant = grantSchema.parse(JSON.parse(createLocalEncryptedCipher("read").decrypt(JSON.parse(material))));
  if (grant.binding !== binding) throw forbidden("The GitLab grant belongs to another Paperclip user or company.");
  return grant;
}

async function saveGrant(config: Config, grant: Grant) {
  const encrypted = createLocalEncryptedCipher("write").encrypt(JSON.stringify(grant));
  await mkdir(config.directory, { recursive: true, mode: 0o700 });
  const file = grantFile(config, grant.binding);
  const temporary = file + "." + randomBytes(12).toString("hex");
  try {
    await writeFile(temporary, JSON.stringify(encrypted), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function exchange(config: Config, binding: string, fields: Record<string, string>) {
  const response = await fetch(gitlabOrigin + "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, ...fields }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!response?.ok) throw unprocessable("GitLab authorization failed. Reconnect GitLab or try again later.");
  const parsed = tokenResponse.safeParse(await response.json().catch(() => null));
  if (!parsed.success || !scopes.every(scope => parsed.data.scope.split(/\s+/).includes(scope))) {
    throw unprocessable("GitLab did not grant repository read access. Reconnect GitLab with the requested permissions.");
  }
  const grant = {
    binding,
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token,
    expiresAt: Date.now() + parsed.data.expires_in * 1_000,
  };
  await saveGrant(config, grant);
  return grant.accessToken;
}

export function gitlabProjectOAuth() {
  const pending = new Map<string, Pending>();
  const exchanges = new Map<string, Promise<string | null>>();

  return {
    start(config: Config, owner: Owner) {
      const now = Date.now();
      const binding = bindingFor(config, owner);
      for (const [state, attempt] of pending) {
        if (attempt.expiresAt <= now || attempt.binding === binding) pending.delete(state);
      }
      if (pending.size >= 256) throw conflict("Too many GitLab authorization attempts are pending. Try again shortly.");
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      pending.set(state, { ...owner, verifier, binding, expiresAt: now + pendingLifetimeMs });
      const url = new URL("/oauth/authorize", gitlabOrigin);
      url.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: "code",
        scope: scopes.join(" "),
        state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return url.href;
    },
    owner(state: string, userId: string) {
      const attempt = pending.get(state);
      if (!attempt || attempt.userId !== userId || attempt.expiresAt <= Date.now()) return null;
      return { companyId: attempt.companyId, userId };
    },
    async complete(config: Config, owner: Owner, state: string, code: string | undefined) {
      const binding = bindingFor(config, owner);
      const attempt = pending.get(state);
      if (!attempt || attempt.binding !== binding || attempt.expiresAt <= Date.now()) {
        throw forbidden("Restart the GitLab authorization from Paperclip.");
      }
      pending.delete(state);
      if (!code) return false;
      if (exchanges.has(binding)) throw conflict("GitLab authorization is already in progress. Try again shortly.");
      const exchanging = exchange(config, binding, {
        grant_type: "authorization_code", code, code_verifier: attempt.verifier,
      });
      exchanges.set(binding, exchanging);
      try {
        await exchanging;
        return true;
      } finally {
        exchanges.delete(binding);
      }
    },
    async accessToken(config: Config, owner: Owner) {
      const binding = bindingFor(config, owner);
      const active = exchanges.get(binding);
      if (active) return active;
      const refreshing = (async () => {
        const grant = await readGrant(config, binding);
        if (!grant) return null;
        if (grant.expiresAt > Date.now() + 60_000) return grant.accessToken;
        return exchange(config, binding, {
          grant_type: "refresh_token", refresh_token: grant.refreshToken,
        });
      })();
      exchanges.set(binding, refreshing);
      try {
        return await refreshing;
      } finally {
        exchanges.delete(binding);
      }
    },
  };
}
