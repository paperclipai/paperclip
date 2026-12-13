import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { BITBUCKET_API_URL, bitbucketOperations } from "./catalog.js";
export {
  BITBUCKET_API_URL,
  BITBUCKET_METHOD,
  BITBUCKET_TOOLS,
  bitbucketRisk,
  isBitbucketConnection,
  isCurrentBitbucketCatalogEntry,
} from "./catalog.js";

export type BitbucketRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const WORKSPACE_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function readAuthHeader(headers: Record<string, string>): string | null {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization" && value.trim()) return value.trim();
  }
  return null;
}

function resolveBitbucketHeaders(headers: Record<string, string>): {
  resolvedHeaders: Record<string, string>;
  secretsToRedact: string[];
} {
  const rawAuth = readAuthHeader(headers);
  if (!rawAuth) {
    return { resolvedHeaders: headers, secretsToRedact: [] };
  }
  const stripped = rawAuth.replace(/^Bearer\s+/i, "").trim();
  const secrets = new Set<string>();
  if (stripped.length >= 6) secrets.add(stripped);

  const nextHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "authorization") nextHeaders[k] = v;
  }

  // Support both Atlassian scoped API tokens / App Passwords (`email:token` -> Basic auth)
  // and Bitbucket Workspace/Repository Access Tokens (single token -> Bearer auth).
  const colonIdx = stripped.indexOf(":");
  if (colonIdx > 0 && colonIdx < stripped.length - 1) {
    const tokenPart = stripped.slice(colonIdx + 1).trim();
    if (tokenPart.length >= 6) secrets.add(tokenPart);
    const encoded = Buffer.from(stripped, "utf8").toString("base64");
    secrets.add(encoded);
    nextHeaders.Authorization = `Basic ${encoded}`;
  } else {
    nextHeaders.Authorization = `Bearer ${stripped}`;
  }
  return { resolvedHeaders: nextHeaders, secretsToRedact: [...secrets] };
}

function deepRedact(value: unknown, secrets: string[]): unknown {
  if (secrets.length === 0) return value;
  const scrubString = (str: string) => {
    let out = str;
    for (const secret of secrets) {
      if (secret && out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    return out;
  };
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map((item) => deepRedact(item, secrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[scrubString(k)] = deepRedact(v, secrets);
    }
    return out;
  }
  return value;
}

function resolveWorkspace(rawWorkspace: unknown): string {
  const workspace = typeof rawWorkspace === "string" ? rawWorkspace.trim() : "";
  if (!workspace || !WORKSPACE_PATTERN.test(workspace)) {
    throw failure(
      422,
      "bitbucket_workspace_invalid",
      "Configure a valid Bitbucket workspace slug (letters, numbers, hyphens, underscores) in connection settings.",
    );
  }
  return workspace;
}

function summarizeRepository(value: unknown) {
  const r = record(value);
  const mainbranch = record(r.mainbranch);
  const links = record(r.links);
  const html = record(links.html);
  return {
    slug: r.slug,
    name: r.name,
    fullName: r.full_name,
    description: r.description ?? "",
    isPrivate: r.is_private,
    language: r.language ?? "",
    mainBranch: typeof mainbranch.name === "string" ? mainbranch.name : null,
    updatedOn: r.updated_on,
    url: typeof html.href === "string" ? html.href : null,
  };
}

function summarizeBranch(value: unknown) {
  const b = record(value);
  const target = record(b.target);
  return {
    name: b.name,
    commitHash: target.hash,
    commitDate: target.date,
    commitMessage: typeof target.message === "string" ? target.message.trim().slice(0, 200) : "",
  };
}

function summarizeCommit(value: unknown) {
  const c = record(value);
  const author = record(c.author);
  const links = record(c.links);
  const html = record(links.html);
  return {
    hash: c.hash,
    date: c.date,
    message: typeof c.message === "string" ? c.message.trim() : "",
    author: author.raw,
    url: typeof html.href === "string" ? html.href : null,
  };
}

function summarizePullRequest(value: unknown) {
  const pr = record(value);
  const author = record(pr.author);
  const source = record(record(pr.source).branch);
  const destination = record(record(pr.destination).branch);
  const links = record(pr.links);
  const html = record(links.html);
  return {
    id: pr.id,
    title: pr.title,
    state: pr.state,
    description: typeof pr.description === "string" ? pr.description : "",
    author: author.display_name ?? author.nickname ?? null,
    sourceBranch: source.name ?? null,
    destinationBranch: destination.name ?? null,
    createdOn: pr.created_on,
    updatedOn: pr.updated_on,
    url: typeof html.href === "string" ? html.href : null,
  };
}

function summarizeIssue(value: unknown) {
  const issue = record(value);
  const content = record(issue.content);
  const reporter = record(issue.reporter);
  const links = record(issue.links);
  const html = record(links.html);
  return {
    id: issue.id,
    title: issue.title,
    state: issue.state,
    kind: issue.kind,
    priority: issue.priority,
    content: typeof content.raw === "string" ? content.raw : "",
    reporter: reporter.display_name ?? reporter.nickname ?? null,
    createdOn: issue.created_on,
    updatedOn: issue.updated_on,
    url: typeof html.href === "string" ? html.href : null,
  };
}

export function bitbucketClient(
  headers: Record<string, string>,
  request: BitbucketRequest,
  workspaceSlug?: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { resolvedHeaders, secretsToRedact } = resolveBitbucketHeaders(headers);

  const transport = createGovernedRestTransport({
    headers: resolvedHeaders,
    request,
    baseUrl: BITBUCKET_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "bitbucket_credential_missing",
        message: "Reconnect Bitbucket to restore its API token.",
        pattern: /^(?:Bearer|Basic) [^\r\n]+$/,
      },
      invalidEndpoint: { code: "bitbucket_invalid_endpoint", message: "Unexpected Bitbucket endpoint." },
      deadlineExceeded: {
        code: "bitbucket_deadline_exceeded",
        message: "The Bitbucket request timed out. A submitted operation may still complete; inspect its state before retrying.",
      },
      inputLimit: { code: "bitbucket_input_limit", message: "The Bitbucket request exceeds 4 MiB." },
      outputLimit: { code: "bitbucket_output_limit", message: "Bitbucket's response exceeded 4 MiB. Request a smaller page." },
      outcomeUnknown: {
        code: "bitbucket_outcome_unknown",
        transportMessage: () => "Bitbucket did not return a result. A submitted write may still complete; inspect its state before retrying.",
        serverErrorMessage: "Bitbucket reported an error after this write. The operation may have completed; inspect its state before retrying.",
        interruptedMessage: "Bitbucket's response was interrupted. Inspect the operation before retrying.",
        unparseableWriteMessage: "Bitbucket returned an unreadable response after the write was submitted. Inspect its state before retrying.",
      },
      invalidResponse: { code: "bitbucket_invalid_response", message: "Bitbucket returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "bitbucket_request_failed",
          status === 401 || status === 403
            ? "Bitbucket denied access. Verify your workspace slug and API token scopes (repository, pullrequest, issue) and reconnect."
            : status === 429
              ? "Bitbucket rate limited this request. Wait before retrying."
              : status === 404
                ? "Bitbucket could not find the requested workspace, repository, pull request, or issue."
                : "Bitbucket could not complete this operation. Check the arguments and token scopes before retrying.",
        );
      },
    },
  });

  const sanitize = (value: unknown) => deepRedact(transport.sanitize(value), secretsToRedact);

  async function send(
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    const response = await transport.send({ path, method, jsonBody: body, query });
    return response.body;
  }

  async function probe() {
    const workspace = resolveWorkspace(workspaceSlug);
    const data = record(await send(`/2.0/repositories/${encodeURIComponent(workspace)}`, "GET", undefined, { pagelen: 1 }));
    if (!Array.isArray(data.values)) {
      throw failure(502, "bitbucket_invalid_response", "Bitbucket did not return a valid repository list.");
    }
    return sanitize({
      workspace,
      repositoryCountSampled: data.values.length,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = bitbucketOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "bitbucket_tool_not_found", "Bitbucket action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "bitbucket_arguments_invalid", "Invalid Bitbucket action arguments.");
    const args = record(parsed.data);
    const workspace = resolveWorkspace(workspaceSlug);
    const ws = encodeURIComponent(workspace);

    let result: unknown;
    switch (name) {
      case "bitbucket_list_repositories": {
        const data = record(
          await send(`/2.0/repositories/${ws}`, "GET", undefined, {
            pagelen: args.pagelen ?? 20,
            page: args.page,
            q: args.q,
          }),
        );
        if (!Array.isArray(data.values)) throw failure(502, "bitbucket_invalid_response", "Invalid Bitbucket repository list.");
        result = {
          workspace,
          repositories: data.values.map(summarizeRepository),
          hasNext: typeof data.next === "string",
        };
        break;
      }
      case "bitbucket_get_repository": {
        const repo = encodeURIComponent(String(args.repoSlug));
        result = summarizeRepository(await send(`/2.0/repositories/${ws}/${repo}`));
        break;
      }
      case "bitbucket_list_branches": {
        const repo = encodeURIComponent(String(args.repoSlug));
        const data = record(
          await send(`/2.0/repositories/${ws}/${repo}/refs/branches`, "GET", undefined, {
            pagelen: args.pagelen ?? 20,
            page: args.page,
            q: args.q,
          }),
        );
        if (!Array.isArray(data.values)) throw failure(502, "bitbucket_invalid_response", "Invalid Bitbucket branch list.");
        result = {
          branches: data.values.map(summarizeBranch),
          hasNext: typeof data.next === "string",
        };
        break;
      }
      case "bitbucket_list_commits": {
        const repo = encodeURIComponent(String(args.repoSlug));
        const data = record(
          await send(`/2.0/repositories/${ws}/${repo}/commits`, "GET", undefined, {
            pagelen: args.pagelen ?? 20,
            page: args.page,
            include: args.include,
          }),
        );
        if (!Array.isArray(data.values)) throw failure(502, "bitbucket_invalid_response", "Invalid Bitbucket commit list.");
        result = {
          commits: data.values.map(summarizeCommit),
          hasNext: typeof data.next === "string",
        };
        break;
      }
      case "bitbucket_list_pull_requests": {
        const repo = encodeURIComponent(String(args.repoSlug));
        const data = record(
          await send(`/2.0/repositories/${ws}/${repo}/pullrequests`, "GET", undefined, {
            state: args.state ?? "OPEN",
            pagelen: args.pagelen ?? 20,
            page: args.page,
          }),
        );
        if (!Array.isArray(data.values)) throw failure(502, "bitbucket_invalid_response", "Invalid Bitbucket pull request list.");
        result = {
          pullRequests: data.values.map(summarizePullRequest),
          hasNext: typeof data.next === "string",
        };
        break;
      }
      case "bitbucket_get_pull_request": {
        const repo = encodeURIComponent(String(args.repoSlug));
        const prId = encodeURIComponent(String(args.pullRequestId));
        result = summarizePullRequest(await send(`/2.0/repositories/${ws}/${repo}/pullrequests/${prId}`));
        break;
      }
      case "bitbucket_list_issues": {
        const repo = encodeURIComponent(String(args.repoSlug));
        const data = record(
          await send(`/2.0/repositories/${ws}/${repo}/issues`, "GET", undefined, {
            pagelen: args.pagelen ?? 20,
            page: args.page,
            q: args.q,
          }),
        );
        if (!Array.isArray(data.values)) throw failure(502, "bitbucket_invalid_response", "Invalid Bitbucket issue list.");
        result = {
          issues: data.values.map(summarizeIssue),
          hasNext: typeof data.next === "string",
        };
        break;
      }
      case "bitbucket_create_pull_request": {
        const repo = encodeURIComponent(String(args.repoSlug));
        const payload: Record<string, unknown> = {
          title: args.title,
          source: { branch: { name: args.sourceBranch } },
        };
        if (args.destinationBranch) payload.destination = { branch: { name: args.destinationBranch } };
        if (args.description !== undefined) payload.description = args.description;
        if (args.closeSourceBranch !== undefined) payload.close_source_branch = args.closeSourceBranch;
        result = summarizePullRequest(await send(`/2.0/repositories/${ws}/${repo}/pullrequests`, "POST", payload));
        break;
      }
      case "bitbucket_add_pull_request_comment": {
        const repo = encodeURIComponent(String(args.repoSlug));
        const prId = encodeURIComponent(String(args.pullRequestId));
        const comment = record(
          await send(`/2.0/repositories/${ws}/${repo}/pullrequests/${prId}/comments`, "POST", {
            content: { raw: args.content },
          }),
        );
        result = {
          id: comment.id,
          content: record(comment.content).raw ?? "",
          createdOn: comment.created_on,
          url: record(record(comment.links).html).href ?? null,
        };
        break;
      }
      case "bitbucket_create_issue": {
        const repo = encodeURIComponent(String(args.repoSlug));
        const payload: Record<string, unknown> = {
          title: args.title,
          kind: args.kind ?? "bug",
          priority: args.priority ?? "major",
        };
        if (args.content !== undefined) payload.content = { raw: args.content };
        result = summarizeIssue(await send(`/2.0/repositories/${ws}/${repo}/issues`, "POST", payload));
        break;
      }
      default:
        throw failure(404, "bitbucket_tool_not_found", "Bitbucket action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
