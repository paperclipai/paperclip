import { execFile } from "node:child_process";
import type { ExternalInboxFetchResult, ExternalInboxFetchedItem } from "./catalog.js";

/**
 * Linear issues that need the user: assigned to them, or labeled "Needs Seb"
 * (override with PAPERCLIP_LINEAR_NEEDS_LABEL), and not finished.
 *
 * The API key is the user's own. Lookup order: PAPERCLIP_LINEAR_API_KEY, then
 * the macOS Keychain item "paperclip-linear" for this account (Settings →
 * Connected sources stores it there when the user pastes a key), then the
 * personal key already saved for feedback ("paperclip-feedback-linear").
 */
const LINEAR_URL = "https://api.linear.app/graphql";
const KEYCHAIN_SERVICE = "paperclip-linear";
const FEEDBACK_KEYCHAIN_SERVICE = "paperclip-feedback-linear";

export type LinearKeyReader = (account: string) => Promise<string | null>;
export type LinearFetch = (body: { query: string; variables?: Record<string, unknown> }, key: string) => Promise<unknown>;

function keychainRead(args: string[]): Promise<string | null> {
  return new Promise(resolve => {
    execFile("security", ["find-generic-password", ...args, "-w"], { timeout: 10_000 },
      (error, stdout) => resolve(error ? null : String(stdout).trim() || null));
  });
}

export const readLinearKey: LinearKeyReader = async (account) => {
  const fromEnv = process.env.PAPERCLIP_LINEAR_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (process.platform !== "darwin") return null;
  return (await keychainRead(["-s", KEYCHAIN_SERVICE, "-a", account]))
    ?? (await keychainRead(["-s", FEEDBACK_KEYCHAIN_SERVICE]));
};

/**
 * Saves a pasted Linear key to this Mac's Keychain (updating any existing
 * item). The key goes only to `security` as an argument, with no shell; it is
 * never logged, returned or stored anywhere else. Errors carry no command
 * line, since execFile's message would include the key.
 */
export async function storeLinearKey(account: string, apiKey: string): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Saving a Linear key needs the macOS Keychain");
  await new Promise<void>((resolve, reject) => {
    execFile("security", ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", account, "-w", apiKey], { timeout: 10_000 },
      error => (error ? reject(new Error("Couldn't save the Linear key to the Keychain")) : resolve()));
  });
}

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
  if (!key) throw new Error(`No Linear API key for ${account}. Paste one in Settings → Notifications → Connected sources.`);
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
