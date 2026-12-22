import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createGitHubAppCredentialMinter, resolveGitHubAppAuthorization } from "./app-credentials.js";
import { publishLowTrustDraftPullRequest } from "../../native-runtime/propose-pull-request-github.js";
import { extractLocalWorkspaceGitPatch } from "../../native-runtime/propose-pull-request-extractors.js";
import { buildLowTrustProposalBranchName, buildLowTrustPullRequestBody, validateProposedPullRequestPatch } from "../../native-runtime/propose-pull-request-safety.js";

const { privateKey: TEST_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Paperclip Support Bot",
      GIT_AUTHOR_EMAIL: "support-bot[bot]@users.noreply.github.com",
      GIT_COMMITTER_NAME: "Paperclip Support Bot",
      GIT_COMMITTER_EMAIL: "support-bot[bot]@users.noreply.github.com",
    },
  }).trim();
}

describe("GitHub App bot E2E commit -> push -> Draft PR flow", () => {
  it("mints a single-repo GitHub App token, validates a real sandbox commit, pushes to low-trust/*, and opens a Draft PR", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-gh-app-e2e-"));
    try {
      const bareRepo = path.join(tmp, "remote.git");
      const workRepo = path.join(tmp, "sandbox");
      fs.mkdirSync(bareRepo);
      git(bareRepo, ["init", "--bare", "--initial-branch=master"]);

      git(tmp, ["clone", bareRepo, workRepo]);
      fs.writeFileSync(path.join(workRepo, "README.md"), "# Demo repo\n", "utf8");
      git(workRepo, ["add", "README.md"]);
      git(workRepo, ["commit", "-m", "Initial commit"]);
      git(workRepo, ["push", "origin", "master"]);
      const baseSha = git(workRepo, ["rev-parse", "HEAD"]);

      // Agent makes a real bugfix commit inside its isolated sandbox
      fs.writeFileSync(path.join(workRepo, "README.md"), "# Demo repo\n\nFixed null guard.\n", "utf8");
      git(workRepo, ["add", "README.md"]);
      git(workRepo, ["commit", "-m", "fix: handle null guard"]);

      // 1. Mint a real single-repo GitHub App installation token via the credential minter
      const prPayloads: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const auth = headers.authorization ?? headers.Authorization ?? "";

        if (target === "https://api.github.com/repos/paperclipai/paperclip/installation") {
          return new Response(JSON.stringify({ id: 424242 }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (target === "https://api.github.com/app/installations/424242/access_tokens") {
          expect(JSON.parse(String(init?.body))).toEqual({ repositories: ["paperclip"] });
          return new Response(
            JSON.stringify({ token: "ghs_e2e_bot_installation_token", expires_at: "2099-01-01T00:00:00.000Z" }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (target.startsWith("https://api.github.com/repos/paperclipai/paperclip/pulls") && (init?.method ?? "GET") === "GET") {
          return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (target === "https://api.github.com/repos/paperclipai/paperclip/pulls" && init?.method === "POST") {
          const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          prPayloads.push({ url: target, auth, body: parsedBody });
          return new Response(
            JSON.stringify({
              number: 9001,
              html_url: "https://github.com/paperclipai/paperclip/pull/9001",
              draft: true,
              head: { ref: parsedBody.head, sha: "abc1234" },
              base: { ref: parsedBody.base },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (target === "https://api.github.com/repos/paperclipai/paperclip/issues/9001/labels") {
          return new Response(JSON.stringify([{ name: "low-trust-proposed" }]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${target}`);
      });

      const minter = createGitHubAppCredentialMinter({ fetchImpl: fetchMock as unknown as typeof fetch });
      const authorized = await resolveGitHubAppAuthorization({
        minter,
        connection: {
          id: "conn-bot-1",
          companyId: "company-1",
          transport: "mcp_remote",
          config: {
            sourceTemplateKey: "github",
            connectionMethodKey: "github-app",
            methodConfig: { appId: "555111" },
          },
        },
        grant: {
          id: "grant-plain-support",
          credentialSecretRefs: [{ secretId: "sec-pem", configPath: "credentials.privateKey", versionSelector: "latest" }],
        },
        repoFullName: "paperclipai/paperclip",
        readRef: async () => TEST_PEM,
      });

      expect(authorized.token).toBe("ghs_e2e_bot_installation_token");

      // 2. Extract and validate the real sandbox commit diff
      const extracted = await extractLocalWorkspaceGitPatch({
        workspaceRoot: workRepo,
        baseBranch: "master",
      });
      const validation = validateProposedPullRequestPatch(extracted);
      expect(validation.ok).toBe(true);
      if (!validation.ok) throw new Error(validation.reason);

      // 3. Push to low-trust/* branch on the bare remote & open a Draft PR using the minted bot token
      const branchName = buildLowTrustProposalBranchName("fix-null-guard", "a1b2c3d4");
      const prBody = buildLowTrustPullRequestBody("Fixes null guard reported via Plain support.", {
        issueIdentifier: "PAP-12588",
        issueId: "eec08359-b4c9-41e1-bc02-354cf726f224",
        agentName: "Plain Support",
        agentId: "466292be-86ce-4146-b4d1-f3fcab0d747a",
        branchName,
        baseBranch: "master",
        changedFiles: validation.summary.changedFiles,
        additions: validation.summary.additions,
        deletions: validation.summary.deletions,
      });

      const published = await publishLowTrustDraftPullRequest({
        repoUrl: bareRepo,
        hostname: "github.com",
        owner: "paperclipai",
        repo: "paperclip",
        baseBranch: "master",
        baseSha,
        branchName,
        title: "fix: handle null guard",
        body: prBody,
        patch: extracted.patch,
        token: authorized.token,
        authorName: "Paperclip Support Bot",
        authorEmail: "support-bot[bot]@users.noreply.github.com",
        fetchImpl: fetchMock as never,
      });

      expect(published.draft).toBe(true);
      expect(published.number).toBe(9001);
      expect(published.headRef).toBe("low-trust/fix-null-guard-a1b2c3d4");

      // Verify the bare remote actually received the commit on refs/heads/low-trust/fix-null-guard-a1b2c3d4
      const refs = git(bareRepo, ["for-each-ref", "--format=%(refname)"]);
      expect(refs).toContain("refs/heads/low-trust/fix-null-guard-a1b2c3d4");
      const pushedDiff = git(bareRepo, ["diff", "master..low-trust/fix-null-guard-a1b2c3d4"]);
      expect(pushedDiff).toContain("Fixed null guard.");

      // Verify the GitHub PR API was called with the minted bot token and draft: true
      expect(prPayloads).toHaveLength(1);
      expect(prPayloads[0]!.auth).toBe("Bearer ghs_e2e_bot_installation_token");
      expect(prPayloads[0]!.body).toMatchObject({
        draft: true,
        base: "master",
        head: "low-trust/fix-null-guard-a1b2c3d4",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
