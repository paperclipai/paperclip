import { execFile } from "node:child_process";
import type { ExternalInboxFetchResult, ExternalInboxFetchedItem } from "./catalog.js";

/**
 * Linear issues that need the user: assigned to them, or labeled "Needs Seb"
 * (override with PAPERCLIP_LINEAR_NEEDS_LABEL), and not finished.
 *
 * The API key is the user's own. It comes from PAPERCLIP_LINEAR_API_KEY, or
 * from the macOS Keychain item the user adds themselves:
 *   security add-generic-password -s paperclip-linear -a <account> -w
 */
const LINEAR_URL = "https://api.linear.app/graphql";
const KEYCHAIN_SERVICE = "paperclip-linear";

export type LinearKeyReader = (account: string) => Promise<string | null>;
export type LinearFetch = (body: { query: string; variables?: Record<string, unknown> }, key: string) => Promise<unknown>;

export const readLinearKey: LinearKeyReader = async (account) => {
  const fromEnv = process.env.PAPERCLIP_LINEAR_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (process.platform !== "darwin") return null;
  return new Promise(resolve => {
    execFile("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"], { timeout: 10_000 },
      (error, stdout) => resolve(error ? null : String(stdout).trim() || null));
  });
};

export const linearFetch: LinearFetch = async (body, key) => {
  const response = await fetch(LINEAR_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: key },
    body: JSON.stringify(body),
  });
  const json = await response.json() as { data?: unknown; errors?: Array<{ message?: string }> };
  if (!response.ok || json.errors?.length) {
    throw new Error(`Linear request failed: ${json.errors?.[0]?.message ?? response.status}`);
  }
  return json.data;
};

const ISSUES_QUERY = `query NeedsMe($label: String!) {
  issues(first: 50, orderBy: updatedAt, filter: {
    state: { type: { nin: ["completed", "canceled"] } },
    or: [{ assignee: { isMe: { eq: true } } }, { labels: { name: { eqIgnoreCase: $label } } }]
  }) {
    nodes { id identifier title url updatedAt createdAt state { name } creator { name } labels { nodes { name } } }
  }
}`;

type LinearIssue = {
  id: string; identifier: string; title: string; url: string; updatedAt: string; createdAt: string;
  state?: { name?: string } | null; creator?: { name?: string } | null; labels?: { nodes?: Array<{ name?: string }> } | null;
};

export function mapLinearIssue(issue: LinearIssue): ExternalInboxFetchedItem {
  const labels = (issue.labels?.nodes ?? []).flatMap(label => label.name ? [label.name] : []);
  return {
    externalId: issue.id,
    threadId: null,
    title: `${issue.identifier} ${issue.title}`,
    sender: issue.creator?.name ?? null,
    snippet: issue.state?.name ? `Status: ${issue.state.name}` : null,
    url: issue.url,
    receivedAt: new Date(issue.updatedAt),
    payload: { identifier: issue.identifier, state: issue.state?.name ?? null, labels },
  };
}

async function requireKey(account: string, readKey: LinearKeyReader) {
  const key = await readKey(account);
  if (!key) throw new Error(`No Linear API key for ${account}. Add one to the Keychain as ${KEYCHAIN_SERVICE}.`);
  return key;
}

export async function fetchLinearNeedsMe(
  account: string,
  deps: { readKey?: LinearKeyReader; request?: LinearFetch } = {},
): Promise<ExternalInboxFetchResult> {
  const key = await requireKey(account, deps.readKey ?? readLinearKey);
  const label = process.env.PAPERCLIP_LINEAR_NEEDS_LABEL?.trim() || "Needs Seb";
  const data = await (deps.request ?? linearFetch)({ query: ISSUES_QUERY, variables: { label } }, key) as
    { issues?: { nodes?: LinearIssue[] } };
  const nodes = data.issues?.nodes ?? [];
  return { items: nodes.map(mapLinearIssue), complete: nodes.length < 50 };
}

export async function linearComment(
  account: string,
  issueId: string,
  body: string,
  deps: { readKey?: LinearKeyReader; request?: LinearFetch } = {},
) {
  const key = await requireKey(account, deps.readKey ?? readLinearKey);
  await (deps.request ?? linearFetch)({
    query: "mutation Comment($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }",
    variables: { issueId, body },
  }, key);
}
