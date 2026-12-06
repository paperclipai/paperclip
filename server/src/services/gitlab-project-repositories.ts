import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { HttpError, forbidden, unprocessable } from "../errors.js";

import { gitlabOAuthConfig, gitlabOrigin } from "./gitlab-project-oauth.js";

const exec = promisify(execFile);
const namespacePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const projectSchema = z.object({
  id: z.number().int().positive().safe(),
  path_with_namespace: z.string().regex(namespacePattern),
  default_branch: z.string().min(1).nullable(),
  visibility: z.enum(["public", "internal", "private"]),
  archived: z.boolean().optional().default(false),
});

export function gitlabProjectConfig(companyId: string) {
  const { PAPERCLIP_GITLAB_COMPANY_ID, PAPERCLIP_GITLAB_GROUP: group,
    PAPERCLIP_GITLAB_TOKEN_FILE: tokenFile, PAPERCLIP_GITLAB_CLONE_ROOT: root } = process.env;
  if (PAPERCLIP_GITLAB_COMPANY_ID !== companyId || !group || !namespacePattern.test(group)
      || !root || !path.isAbsolute(root)) return null;
  if (process.env.PAPERCLIP_GITLAB_OAUTH_CLIENT_ID || process.env.PAPERCLIP_GITLAB_OAUTH_REDIRECT_URI) {
    const oauth = gitlabOAuthConfig(root);
    return oauth ? { group, root, oauth } : null;
  }
  return tokenFile && path.isAbsolute(tokenFile) ? { group, tokenFile, root } : null;
}
type Config = { group: string; root: string } & (
  { tokenFile: string } | { oauthToken: string }
);

async function readCredential(config: Config): Promise<{ token: string; headers: HeadersInit }> {
  if ("oauthToken" in config) return { token: config.oauthToken, headers: { Authorization: "Bearer " + config.oauthToken } };
  const token = await readToken(config.tokenFile);
  return { token, headers: { "PRIVATE-TOKEN": token } };
}

async function readToken(tokenFile: string) {
  const info = await stat(tokenFile).catch(() => null);
  if (!info?.isFile() || (info.mode & 0o077) !== 0) {
    throw unprocessable("Configure a readable, owner-only GitLab token file on the Paperclip host.");
  }
  const token = (await readFile(tokenFile, "utf8")).trim();
  if (!token || /\s/.test(token)) throw unprocessable("The configured GitLab token is invalid.");
  return token;
}

export class GitLabRepositoryAuthorizationError extends HttpError {
  constructor() {
    super(422, "GitLab rejected repository access. Check the connection and group permissions.");
  }
}

async function request(headers: HeadersInit, pathname: string) {
  const response = await fetch(new URL("/api/v4/" + pathname, gitlabOrigin), {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (response?.status === 401 || response?.status === 403) throw new GitLabRepositoryAuthorizationError();
  if (!response?.ok) throw unprocessable("Could not read GitLab repositories with the configured credential.");
  return response.json();
}

function eligible(config: Config, repo: z.infer<typeof projectSchema>) {
  return !repo.archived && Boolean(repo.default_branch)
    && repo.path_with_namespace.toLowerCase().startsWith(config.group.toLowerCase() + "/");
}

export async function listGitlabProjects(config: Config, search: string, page: number) {
  const query = new URLSearchParams({
    include_subgroups: "true", with_shared: "false", archived: "false",
    order_by: "path", sort: "asc", per_page: "30", page: String(page), search,
  });
  const { headers } = await readCredential(config);
  const result = z.array(projectSchema).parse(await request(headers, "groups/" + encodeURIComponent(config.group) + "/projects?" + query));
  return {
    repositories: result.filter(repo => eligible(config, repo)).map(repo => ({
      id: String(repo.id), fullName: repo.path_with_namespace, defaultBranch: repo.default_branch!,
      private: repo.visibility !== "public",
    })),
    hasNextPage: result.length === 30,
  };
}

export async function cloneGitlabProject(config: Config, id: string) {
  const { token, headers } = await readCredential(config);
  const repo = projectSchema.parse(await request(headers, "projects/" + encodeURIComponent(id)));
  if (String(repo.id) !== id || !eligible(config, repo)) throw forbidden("GitLab repository is outside the configured project catalog.");
  let directory: string | undefined;
  try {
    await mkdir(config.root, { recursive: true, mode: 0o700 });
    const root = await mkdtemp(path.join(config.root, "gitlab-"));
    directory = root;
    const cwd = path.join(root, "checkout");
    const askpass = path.join(root, "git-askpass");
    const url = gitlabOrigin + "/" + repo.path_with_namespace + ".git";
    const discard = () => rm(root, { recursive: true, force: true });
    await writeFile(askpass, '#!/bin/sh\ncase "$1" in\n  *Username*) printf "%s\\n" oauth2 ;;\n  *Password*) printf "%s\\n" "$PAPERCLIP_GITLAB_CLONE_TOKEN" ;;\n  *) exit 1 ;;\nesac\n', { mode: 0o700, flag: "wx" });
    await chmod(askpass, 0o700);
    await exec("git", ["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null",
      "-c", "http.followRedirects=false", "clone", "--no-recurse-submodules",
      "--branch", repo.default_branch!, "--", url, cwd], {
      timeout: 120_000, maxBuffer: 256 * 1024,
      env: { PATH: process.env.PATH, LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null", GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: "0",
        PAPERCLIP_GITLAB_CLONE_TOKEN: token },
    });
    await rm(askpass);
    return { workspace: { name: repo.path_with_namespace, cwd, repoUrl: url,
      repoRef: repo.default_branch, sourceType: "local_path" as const,
      metadata: { gitlabProjectId: id } }, discard };
  } catch {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw unprocessable("Could not clone the GitLab repository on the Paperclip host. Check repository access and the default branch.");
  }
}

type GitLabCheckout = Awaited<ReturnType<typeof cloneGitlabProject>>;

export async function discardGitlabCheckouts(checkouts: GitLabCheckout[]) {
  await Promise.allSettled(checkouts.map(checkout => checkout.discard()));
}

export async function cloneGitlabProjects(config: Config, ids: string[]) {
  const uniqueIds = [...new Set(ids)];
  const checkouts: GitLabCheckout[] = [];
  for (let start = 0; start < uniqueIds.length; start += 3) {
    const results = await Promise.allSettled(uniqueIds.slice(start, start + 3).map(id => cloneGitlabProject(config, id)));
    for (const result of results) {
      if (result.status === "fulfilled") checkouts.push(result.value);
    }
    const failed = results.find(result => result.status === "rejected");
    if (failed) {
      await discardGitlabCheckouts(checkouts);
      throw failed.reason;
    }
  }
  return checkouts;
}
