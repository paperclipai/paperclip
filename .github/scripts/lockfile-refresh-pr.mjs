import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readActionsJson, shouldReuseRefreshHead } from './lockfile-refresh-ci.mjs';
import { isRefreshPrAuthor, LOCKFILES, REFRESH_BRANCH, REFRESH_PR_AUTHOR, REPORT_LOCK_FILES } from './lockfile-trust.mjs';

export const REFRESH_FILES = [...LOCKFILES, ...REPORT_LOCK_FILES, 'tests/runner-e2e/source-sdk-public-inputs.json'];

const ghCommand = (args) => execFileSync('gh', args, { encoding: 'utf8' }).trim();
const gitCommand = (args) => execFileSync('git', [
  '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args,
], { encoding: 'utf8' }).trim();

export function publishRefresh({ repository, headSha, bodyFile, gh = ghCommand, git = gitCommand, readActions }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Invalid refresh repository');
  if (headSha && !/^[a-f0-9]{40}$/.test(headSha)) throw new Error('Invalid prepared commit');
  const owner = repository.split('/')[0];
  const candidates = JSON.parse(gh(['api', '--method', 'GET', `repos/${repository}/pulls`,
    '-f', 'state=open', '-f', 'base=master', '-f', `head=${owner}:${REFRESH_BRANCH}`, '--paginate', '--slurp'])).flat();
  const owned = candidates.filter((pr) => pr.head?.repo?.full_name === repository && pr.head.ref === REFRESH_BRANCH
    && pr.base?.repo?.full_name === repository && pr.base.ref === 'master').map((pr) => ({
    url: pr.html_url, author: pr.user, headRefOid: pr.head.sha, autoMergeRequest: pr.auto_merge,
  }));
  if (owned.length > 1) throw new Error('More than one refresh pull request is open');
  const pr = owned[0];
  if (pr && !isRefreshPrAuthor(pr.author?.login)) throw new Error('The refresh pull request has an unexpected author');
  const migrating = pr?.author.login === REFRESH_PR_AUTHOR;
  if (pr?.autoMergeRequest) gh(['pr', 'merge', pr.url, '--repo', repository, '--disable-auto']);
  if (!headSha) return { prUrl: '', headSha: '', reused: false };
  if (git(['rev-parse', 'HEAD']) !== headSha) throw new Error('The prepared commit changed before publication');

  const branchRef = `refs/heads/${REFRESH_BRANCH}`;
  const remote = git(['ls-remote', 'origin', branchRef]);
  const [remoteHead = '', remoteRef] = remote.split(/\s+/);
  if (remote && (!/^[a-f0-9]{40}$/.test(remoteHead) || remoteRef !== branchRef)) throw new Error('Invalid refresh branch');
  if (pr && remoteHead !== pr.headRefOid) throw new Error('The refresh branch changed during publication');

  let reused = false;
  if (pr) {
    const snapshot = JSON.parse(gh(['pr', 'view', pr.url, '--repo', repository, '--json', 'headRefOid,changedFiles,files']));
    if (snapshot.headRefOid !== remoteHead) throw new Error('The refresh head changed during inspection');
    if (snapshot.changedFiles !== snapshot.files.length || snapshot.files.some((file) => !REFRESH_FILES.includes(file.path))) {
      throw new Error('The refresh pull request contains unexpected files');
    }
    git(['fetch', '--no-tags', '--depth=1', 'origin', remoteHead]);
    let sameFiles = false;
    try {
      git(['diff', '--quiet', remoteHead, headSha, '--', ...REFRESH_FILES]);
      sameFiles = true;
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    if (sameFiles && !migrating) {
      reused = !readActions || shouldReuseRefreshHead({ repository, headSha: remoteHead, read: readActions });
    }
  }

  if (migrating) gh(['pr', 'close', pr.url, '--repo', repository]);
  if (reused) {
    headSha = remoteHead;
  } else {
    git(['push', `--force-with-lease=${branchRef}:${remoteHead}`, 'origin', `${headSha}:${branchRef}`]);
  }
  const currentPr = migrating ? undefined : pr;
  const prUrl = currentPr?.url ?? gh(['pr', 'create', '--repo', repository, '--base', 'master', '--head', REFRESH_BRANCH,
    '--title', 'chore(lockfile): refresh pnpm lockfiles', '--body-file', bodyFile]);
  if (currentPr) gh(['pr', 'edit', prUrl, '--repo', repository, '--body-file', bodyFile]);
  return { prUrl, headSha, reused };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const actionsToken = process.env.ACTIONS_GH_TOKEN;
  const readActions = actionsToken ? (endpoint, pages = false) => readActionsJson(endpoint, pages, actionsToken) : undefined;
  const result = publishRefresh({ repository: process.env.GITHUB_REPOSITORY, headSha: process.env.PREPARED_HEAD_SHA,
    bodyFile: `${process.env.RUNNER_TEMP}/lockfile-pr-body.md`, readActions });
  appendFileSync(process.env.GITHUB_OUTPUT, `pr_url=${result.prUrl}\nhead_sha=${result.headSha}\nreused=${result.reused}\n`);
  console.log(result.prUrl ? `${result.reused ? 'Reused' : 'Published'} refresh ${result.headSha}: ${result.prUrl}` : 'No refresh is needed.');
}
