import { appendFileSync } from 'node:fs';

const token = process.env.GH_TOKEN;
const repository = process.env.GITHUB_REPOSITORY || 'paperclipai/paperclip';
const pullNumber = 26970;

async function api(path, method = 'GET', body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { ok: response.ok, status: response.status, data };
}

const pr = await api(`/repos/${repository}/pulls/${pullNumber}`);
if (!pr.ok) {
  console.error('PR read failed', pr.status, JSON.stringify(pr.data));
  process.exit(1);
}

if (pr.data.state === 'open' && !pr.data.merged) {
  const head = pr.data.head.sha;
  const merge = await api(`/repos/${repository}/pulls/${pullNumber}/merge`, 'PUT', {
    sha: head,
    merge_method: 'squash',
  });
  console.log('merge', merge.status, JSON.stringify(merge.data));
  if (!merge.ok) {
    const mutation = `mutation($id: ID!, $sha: GitObjectID!) {
      enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $sha }) {
        pullRequest { number autoMergeRequest { enabledAt } }
      }
    }`;
    const autoMerge = await api('/graphql', 'POST', {
      query: mutation,
      variables: { id: pr.data.node_id, sha: head },
    });
    console.log('auto-merge', autoMerge.status, JSON.stringify(autoMerge.data));
    const errors = autoMerge.data && autoMerge.data.errors;
    if (!autoMerge.ok || (Array.isArray(errors) && errors.length > 0)) {
      console.error('auto-merge failed');
      process.exit(1);
    }
  }
}

appendFileSync(process.env.GITHUB_OUTPUT, 'pr_url=\nhead_sha=\nreused=false\n');
