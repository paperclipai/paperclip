import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitlabOAuthConfig, gitlabProjectOAuth } from "./gitlab-project-oauth.js";

const owner = { companyId: "example-company", userId: "example-admin" };
const redirectUri = "http://127.0.0.1:3100/api/companies/gitlab-oauth/callback";
const fetchMock = vi.fn();
let root: string;

function config() {
  return gitlabOAuthConfig(root)!;
}

function token(accessToken = "fixture-access", expiresIn = 3600) {
  return Response.json({
    token_type: "Bearer", access_token: accessToken, refresh_token: "fixture-refresh",
    expires_in: expiresIn, scope: "read_api read_repository",
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "project-gitlab-oauth-"));
  vi.stubEnv("PAPERCLIP_GITLAB_OAUTH_CLIENT_ID", "public-fixture-client");
  vi.stubEnv("PAPERCLIP_GITLAB_OAUTH_REDIRECT_URI", redirectUri);
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "ab".repeat(32));
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe("GitLab project OAuth", () => {
  it("uses a fixed OAuth callback and permits HTTP only on loopback", () => {
    expect(config().redirectUri).toBe(redirectUri);
    vi.stubEnv("PAPERCLIP_GITLAB_OAUTH_REDIRECT_URI", redirectUri.replace("127.0.0.1", "example.com"));
    expect(gitlabOAuthConfig(root)).toBeNull();
    vi.stubEnv("PAPERCLIP_GITLAB_OAUTH_REDIRECT_URI", redirectUri + "?next=external");
    expect(gitlabOAuthConfig(root)).toBeNull();
  });

  it("exchanges a single-use PKCE code and persists an encrypted per-user company grant", async () => {
    const oauth = gitlabProjectOAuth();
    const url = new URL(oauth.start(config(), owner));
    const state = url.searchParams.get("state")!;
    expect(url.origin).toBe("https://gitlab.com");
    expect(url.searchParams.get("scope")).toBe("read_api read_repository");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(oauth.owner(state, "another-admin")).toBeNull();
    expect(oauth.owner(state, owner.userId)).toEqual(owner);
    await expect(oauth.complete(config(), { ...owner, companyId: "outside" }, state, "fixture-code")).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(token());
    await expect(oauth.complete(config(), owner, state, "fixture-code")).resolves.toBe(true);
    const [endpoint, options] = fetchMock.mock.calls[0]!;
    expect(endpoint).toBe("https://gitlab.com/oauth/token");
    expect(options.redirect).toBe("error");
    expect(options.body.get("code")).toBe("fixture-code");
    expect(createHash("sha256").update(options.body.get("code_verifier")!).digest("base64url"))
      .toBe(url.searchParams.get("code_challenge"));
    expect(options.body.has("client_secret")).toBe(false);
    await expect(oauth.complete(config(), owner, state, "fixture-code")).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [name] = await readdir(config().directory);
    const file = path.join(config().directory, name!);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).not.toContain("fixture-access");
    const restarted = gitlabProjectOAuth();
    await expect(restarted.accessToken(config(), owner)).resolves.toBe("fixture-access");
    await expect(restarted.accessToken(config(), { ...owner, userId: "another-admin" })).resolves.toBeNull();
    await expect(restarted.accessToken(config(), { ...owner, companyId: "outside" })).resolves.toBeNull();
  });

  it("refreshes an expired grant once for concurrent requests", async () => {
    const oauth = gitlabProjectOAuth();
    const state = new URL(oauth.start(config(), owner)).searchParams.get("state")!;
    fetchMock.mockResolvedValueOnce(token("initial", 1)).mockResolvedValueOnce(token("refreshed"));
    await oauth.complete(config(), owner, state, "fixture-code");
    await expect(Promise.all([
      oauth.accessToken(config(), owner), oauth.accessToken(config(), owner),
    ])).resolves.toEqual(["refreshed", "refreshed"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const options = fetchMock.mock.calls[1]![1];
    expect(options.body.get("grant_type")).toBe("refresh_token");
    expect(options.body.get("refresh_token")).toBe("fixture-refresh");
    await expect(gitlabProjectOAuth().accessToken(config(), owner)).resolves.toBe("refreshed");
  });
});
