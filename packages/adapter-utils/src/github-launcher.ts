import { isAbsolute } from "node:path";

/** Standalone source for local, SSH, and sandbox runtimes. No secrets in files. */
export function githubLauncherSource(options: { brokerFile?: boolean; interpreterPath?: string; anonymous?: boolean } = {}): string {
  if (options.interpreterPath !== undefined && (typeof options.interpreterPath !== "string"
    || !isAbsolute(options.interpreterPath) || /[\s\0]/u.test(options.interpreterPath))) {
    throw new Error("GitHub launcher interpreter must be an absolute path without whitespace");
  }
  // A controller restart stops a task's broker while its provider keeps running,
  // then publishes a replacement to broker.json. Only that file can change, so
  // only broker-file launchers wait for it; an inherited URL never recovers.
  const brokerRecoveryMs = options.brokerFile ? 60_000 : 0;
  const anonymousLauncher = options.anonymous === true;
  return String.raw`#!${options.interpreterPath ?? "/usr/bin/env node"}
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
// A local git command runs with this launcher as GIT_ASKPASS. Git asks it only
// when no credential helper answers a request, for example when it fetches a
// blob that a blobless clone left at a private origin. Git passes one prompt.
const askpassPrompt = process.env.PAPERCLIP_GITHUB_OPERATION_ACTIVE === 'local' && process.argv.length === 3
  ? /^(Username|Password) for '([^']+)': $/.exec(process.argv[2]) : null;
// Only GitHub over HTTPS gets an answer. A GitHub username needs no broker answer.
const askpassUrl = askpassPrompt ? (() => { try { return new URL(askpassPrompt[2]); } catch { return null; } })() : null;
const askpassGitHub = Boolean(askpassUrl && askpassUrl.protocol === 'https:'
  && ['github.com', 'www.github.com'].includes(askpassUrl.hostname) && !askpassUrl.port);
// A PATH shim can capture this launcher's absolute path and call it again.
// Reject that cycle before resolving another executable or capturing authority.
// Only a prompt from a local operation, which holds no credential, may continue.
if (process.env.PAPERCLIP_GITHUB_OPERATION_ACTIVE && !askpassPrompt) {
  process.stderr.write('Paperclip: GitHub launcher_recursion_rejected.\n');
  process.exit(126);
}
const directory = path.dirname(fs.realpathSync(process.argv[1]));
const program = path.basename(process.argv[1]);
const originalPath = (process.env.PATH || '').split(path.delimiter).filter(p => {
  try { return fs.realpathSync(p) !== directory; } catch { return true; }
});
const executable = originalPath.map(p => path.join(p, program)).find(p => {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
});
if (!['git', 'gh'].includes(program) || !executable) {
  process.stderr.write('Paperclip: requested GitHub command is not installed.\n');
  process.exit(127);
}
const localGitCommands = new Set(['init', 'status', 'add', 'config', 'rev-parse', 'log', 'diff', 'diff-files', 'write-tree', 'show', 'branch', 'checkout', 'switch', 'restore', 'reset', 'rm', 'mv', 'worktree', 'grep', 'blame', 'describe', 'ls-files', 'ls-tree', 'cat-file', 'rev-list', 'merge-base', 'show-ref', 'for-each-ref', 'symbolic-ref', 'check-ignore', 'version', 'help']);
const gitValueOptions = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source'];
const gitFlagOptions = ['-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--no-lazy-fetch', '--no-optional-locks', '--no-advice', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs'];
const localGhCommands = new Set(['--version', '--help', '-h', 'version', 'help']);
function isLocalCommand(args) {
  if (program === 'gh') return args.length > 0 && localGhCommands.has(args[0]);
  if (program !== 'git') return false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (gitValueOptions.includes(arg)) { index += 1; continue; }
    if (gitValueOptions.some(option => arg.startsWith(option + '='))) continue;
    if (gitFlagOptions.includes(arg)) continue;
    return arg === '--version' || arg === '--help' || localGitCommands.has(arg);
  }
  return false;
}
const remoteGitCommands = new Set(['clone', 'fetch', 'push', 'ls-remote']);
function mentionsGithub(value) {
  if (/github/i.test(value)) return true;
  try { return /github/i.test(decodeURIComponent(value)); } catch { return true; }
}
function remoteHost(value) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try { return { host: new URL(value).hostname.toLowerCase() }; } catch { return { unknown: true }; }
  }
  const scp = /^(?:([^@\/:]+)@)?([^\/:]+):(?!\/\/)/.exec(value);
  if (scp && !value.startsWith('.') && (scp[1] || scp[2].includes('.'))) return { host: scp[2].toLowerCase() };
  return null;
}
function targetsOnlyOtherHosts(args, env) {
  if (program !== 'git') return false;
  const location = [];
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index];
    if (gitValueOptions.includes(arg)) { location.push(arg, args[index + 1]); index += 1; continue; }
    if (gitValueOptions.some(option => arg.startsWith(option + '='))) { location.push(arg); continue; }
    if (gitFlagOptions.includes(arg)) continue;
    break;
  }
  const command = args[index];
  if (!remoteGitCommands.has(command) || location.some(value => value === undefined)) return false;
  const rest = args.slice(index + 1);
  const keepsBroker = arg => mentionsGithub(arg) || arg === '-c' || arg.startsWith('--config') || arg.startsWith('--recurse-submodules')
    || arg === '--recursive' || arg.startsWith('--recursive=') || arg === '--mirror' || arg.startsWith('--repo');
  if (rest.some(keepsBroker)) return false;
  const probeEnv = { ...env, PATH: originalPath.join(path.delimiter), GIT_TERMINAL_PROMPT: '0' };
  const run = probeArgs => {
    const result = spawnSync(executable, [...location, ...probeArgs], { env: probeEnv, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return result.status === 0 && typeof result.stdout === 'string' ? result.stdout : null;
  };
  const candidates = rest.filter(arg => !arg.startsWith('-'));
  if (command === 'push') {
    const rewrites = run(['config', '--get-regexp', 'pushinsteadof$']);
    if (rewrites && /github/i.test(rewrites)) return false;
  }
  const urls = [];
  if (command !== 'clone') {
    const top = run(['rev-parse', '--show-toplevel']);
    if (top === null || fs.existsSync(path.join(top.trim(), '.gitmodules'))) return false;
    const remotes = run(['remote']);
    if (remotes === null) return false;
    for (const name of remotes.split('\n').map(line => line.trim()).filter(Boolean)) {
      candidates.push(name);
      const pushUrls = run(['remote', 'get-url', '--push', '--all', name]);
      if (pushUrls === null) return false;
      urls.push(...pushUrls.split('\n').map(line => line.trim()).filter(Boolean));
      const rawPushUrls = run(['config', '--get-all', 'remote.' + name + '.pushurl']);
      if (rawPushUrls) urls.push(...rawPushUrls.split('\n').map(line => line.trim()).filter(Boolean));
    }
  }
  for (const candidate of candidates) {
    const resolved = run(['ls-remote', '--get-url', candidate]);
    if (resolved === null) return false;
    urls.push(resolved.trim(), candidate);
  }
  let hosts = 0;
  for (const url of urls) {
    if (mentionsGithub(url)) return false;
    const target = remoteHost(url);
    if (!target) continue;
    if (target.unknown || mentionsGithub(target.host)) return false;
    hosts += 1;
  }
  return hosts > 0;
}
// With a Paperclip GitHub connection, repositories are created and forked
// through its tools so access rules, approvals, owner defaults and audit apply.
const connectorRepositoryTools = new Map([['create', 'create_repository'], ['new', 'create_repository'], ['fork', 'fork_repository']]);
function connectorRepositoryTool(args) {
  if (program !== 'gh' || args[0] !== 'repo' || args.includes('--help') || args.includes('-h')) return null;
  return connectorRepositoryTools.get(args[1]) || null;
}
// The local operation that set GIT_ASKPASS serves its password, so one
// operation asks the broker at most once however many objects Git fetches.
function askOperation(socketPath) {
  return new Promise(resolve => {
    let answer = '';
    const socket = require('node:net').connect(socketPath, () => socket.end('password'));
    socket.setEncoding('utf8');
    socket.on('data', chunk => { answer += chunk; });
    socket.once('error', () => resolve(null));
    socket.once('close', hadError => { if (!hadError) resolve(answer); });
  });
}
async function main() {
  if (askpassPrompt) {
    if (!askpassGitHub) { process.exitCode = 1; return; }
    if (askpassPrompt[1] === 'Username') { process.stdout.write('x-access-token\n'); return; }
    const answer = process.env.PAPERCLIP_GITHUB_ASKPASS_SOCKET ? await askOperation(process.env.PAPERCLIP_GITHUB_ASKPASS_SOCKET) : null;
    if (answer !== null) {
      if (answer && !/[\r\n]/.test(answer)) process.stdout.write(answer + '\n');
      else process.exitCode = 1;
      return;
    }
  }
  let env = { ...process.env };
  const anonymousLauncher = ${anonymousLauncher ? 'true' : 'false'};
  let brokerAnonymous = false;
${options.brokerFile ? String.raw`
  delete env.PAPERCLIP_API_URL;
  delete env.PAPERCLIP_API_KEY;
  delete env.PAPERCLIP_GITHUB_BRIDGE_TOKEN;
  env.PAPERCLIP_GITHUB_BROKER_URL = '';
  env.PAPERCLIP_GITHUB_BROKER_TOKEN = '';
  // An unreadable file (for example during a rewrite) keeps the last location.
  // Only a missing file, or one without a usable broker, means the task's access ended.
  const readBroker = () => {
    let broker;
    try { broker = JSON.parse(fs.readFileSync(path.join(directory, 'broker.json'), 'utf8')); }
    catch (error) {
      if (error && error.code === 'ENOENT') { brokerAnonymous = false; return 'absent'; }
      return 'unreadable';
    }
    // A failed replacement bridge publishes empty values without anonymous: true.
    if (!broker || typeof broker.url !== 'string' || typeof broker.token !== 'string' || !broker.url || !broker.token) {
      brokerAnonymous = Boolean(broker && broker.anonymous === true);
      return 'absent';
    }
    brokerAnonymous = false;
    env.PAPERCLIP_GITHUB_BROKER_URL = broker.url;
    env.PAPERCLIP_GITHUB_BROKER_TOKEN = broker.token;
    return 'present';
  };
  readBroker();
` : String.raw`
  const readBroker = () => 'present';
`}
  const diagnostic = (code) => process.stderr.write('Paperclip: GitHub ' + code + '; continuing without managed credentials.\n');
  let connected = false;
  let localOperation = false;
  let closeAskpass = () => {};
  const configRoot = env.GH_CONFIG_DIR || os.tmpdir();
  // A missing/unwritable scratch directory must not break local Git. The
  // fallback deliberately cannot load the host's gh authentication files.
  let configDirectory = path.join(directory, 'unavailable-gh-config');
  let configReady = false;
  let authorReady = false;
  try {
    fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
    configDirectory = fs.mkdtempSync(path.join(configRoot, 'paperclip-github-operation-'));
    fs.chmodSync(configDirectory, 0o700);
    configReady = true;
    process.once('exit', () => { try { fs.rmSync(configDirectory, { recursive: true, force: true }); } catch {} });
    fs.writeFileSync(path.join(configDirectory, 'gitconfig'), '[user]\n\tname = Paperclip\n\temail = noreply@paperclip.ing\n', { mode: 0o600 });
    authorReady = true;
  } catch { diagnostic('configuration_directory_unavailable'); }
  {
    for (const key of Object.keys(env)) {
      if (/^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|PAPERCLIP_GIT_TOKEN|GIT_AUTHOR_.*|GIT_COMMITTER_.*|GIT_CONFIG_.*|GIT_ASKPASS|SSH_ASKPASS|SSH_AUTH_SOCK|GIT_SSH.*)$/.test(key)) delete env[key];
    }
    Object.assign(env, {
      GH_CONFIG_DIR: configDirectory, GH_PROMPT_DISABLED: '1', SSH_AUTH_SOCK: '',
      GIT_CONFIG_GLOBAL: authorReady ? path.join(configDirectory, 'gitconfig') : '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '5', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_1: 'git@github.com:',
      GIT_CONFIG_KEY_2: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_2: 'ssh://git@github.com/',
      GIT_CONFIG_KEY_3: 'core.askPass', GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: 'user.useConfigOnly', GIT_CONFIG_VALUE_4: 'true',
    });
    const base = env.PAPERCLIP_GITHUB_BROKER_URL || env.PAPERCLIP_API_URL;
    const brokerAllowed = !anonymousLauncher && !brokerAnonymous;
    localOperation = !askpassPrompt && isLocalCommand(process.argv.slice(2));
    const askBroker = brokerAllowed && !localOperation && !targetsOnlyOtherHosts(process.argv.slice(2), env);
    // A local command asks no broker. It can still need GitHub when it reads an
    // object that a partial clone did not download, so Git can ask the broker
    // through this launcher then. Git runs GIT_ASKPASS directly, without a shell.
    delete env.PAPERCLIP_GITHUB_ASKPASS_SOCKET;
    if (localOperation && program === 'git' && brokerAllowed && base && env.PAPERCLIP_GITHUB_BROKER_TOKEN) {
      const launcher = env.GIT_ASKPASS = fs.realpathSync(process.argv[1]);
      // The first password prompt runs this launcher once more to ask the broker.
      // Later prompts reuse that answer, which stays in this process's memory.
      // Without the socket, each prompt asks the broker itself.
      let password = null;
      const askBrokerOnce = () => password || (password = new Promise(resolve => {
        const request = spawn(launcher, ["Password for 'https://github.com': "], { env: { ...env,
          PAPERCLIP_GITHUB_OPERATION_ACTIVE: 'local', PAPERCLIP_GITHUB_ASKPASS_SOCKET: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
        let output = '';
        request.stdout.setEncoding('utf8');
        request.stdout.on('data', chunk => { output += chunk; });
        request.once('error', () => resolve(''));
        request.once('close', code => resolve(code === 0 ? output.trim() : ''));
      }));
      const server = require('node:net').createServer({ allowHalfOpen: true }, socket => {
        let request = '';
        socket.setEncoding('utf8');
        socket.on('error', () => {});
        socket.on('data', chunk => { request += chunk; if (request.length > 64) socket.destroy(); });
        socket.on('end', () => {
          if (request !== 'password') { socket.end(); return; }
          askBrokerOnce().then(answer => socket.end(answer));
        });
      });
      // A socket path has a limit of about 100 bytes, and the launcher directory
      // can use most of that. So the socket gets its own private temporary directory.
      let socketPath = null;
      try {
        const socketDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'paperclip-askpass-'));
        process.once('exit', () => { try { fs.rmSync(socketDirectory, { recursive: true, force: true }); } catch {} });
        socketPath = path.join(socketDirectory, 'socket');
      } catch {}
      if (socketPath && await new Promise(resolve => {
        server.once('error', () => resolve(false));
        server.listen(socketPath, () => resolve(true));
      })) {
        server.unref();
        env.PAPERCLIP_GITHUB_ASKPASS_SOCKET = socketPath;
        closeAskpass = () => server.close();
      }
    }
    try {
    let response;
    if (askBroker && base && env.PAPERCLIP_GITHUB_BROKER_TOKEN) {
      // A slow or restarting control plane must not cost the operation its
      // managed identity, so a failed request is retried before giving up.
      // Busy (409) responses and transport failures keep separate budgets, and
      // the body is read inside the retry so a failed read is retried too.
      // Transport failures and 503 responses retry until the recovery deadline,
      // reading the broker location again so a replacement is used once published.
      // Authentication denials (401/403) still end the request at once.
      const recoveryDeadline = Date.now() + ${brokerRecoveryMs};
      let transportFailures = 0, conflicts = 0, result;
      for (;;) {
        try {
          const url = (env.PAPERCLIP_GITHUB_BROKER_URL || env.PAPERCLIP_API_URL).replace(/\/+$/, '').replace(/\/api$/, '') + '/runtime-tools/github/credentials';
          response = await fetch(url, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
            headers: { authorization: 'Bearer ' + (env.PAPERCLIP_GITHUB_BRIDGE_TOKEN || env.PAPERCLIP_API_KEY || env.PAPERCLIP_GITHUB_BROKER_TOKEN),
              'x-paperclip-github-capability': env.PAPERCLIP_GITHUB_BROKER_TOKEN, 'content-type': 'application/json' },
            body: '{}',
          });
          // A sandbox gateway that outlived its controller answers 503 until
          // the replacement broker is published, so it waits like a refusal.
          if (response.status === 503 && Date.now() < recoveryDeadline) {
            await response.arrayBuffer().catch(() => {});
            throw new Error('broker unavailable');
          }
          if (response.status === 409 && conflicts < 29) {
            conflicts += 1;
            await response.arrayBuffer();
            await new Promise(resolve => setTimeout(resolve, 1000));
            continue;
          }
          result = response.ok ? await response.json() : null;
          break;
        } catch (error) {
          transportFailures += 1;
          if (transportFailures >= 3 && Date.now() >= recoveryDeadline) throw error;
          if (transportFailures === 3) {
            process.stderr.write('Paperclip: GitHub credential service is not reachable; waiting up to ' +
              Math.ceil((recoveryDeadline - Date.now()) / 1000) + ' seconds for it to return.\n');
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(500 * transportFailures, 2000)));
          // A removed broker file means the task's access ended; nothing will return.
          if (readBroker() === 'absent') throw error;
        }
      }
      if (!response.ok) {
        diagnostic(response.status === 401 || response.status === 403 ? 'capability_rejected' : 'broker_response_unavailable');
      } else {
      if (result.status === 'unavailable') {
        const reason = typeof result.reason === 'string'
          ? result.reason.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 500)
          : 'Check the GitHub connection in Paperclip';
        process.stderr.write('Paperclip: GitHub access unavailable: ' + reason + '. Continuing without GitHub credentials.\n');
      }
      connected = result.status === 'available';
      if (result.status === 'available' && configReady) {
        for (const [key, value] of Object.entries(result.env || {})) {
          if (/^(GH_TOKEN|GITHUB_TOKEN|PAPERCLIP_GIT_TOKEN|GIT_TERMINAL_PROMPT|GIT_AUTHOR_(NAME|EMAIL)|GIT_COMMITTER_(NAME|EMAIL)|GIT_CONFIG_COUNT|GIT_CONFIG_(KEY|VALUE)_\d+)$/.test(key) && typeof value === 'string') env[key] = value;
        }
      }
      }
    } else if (askBroker) { diagnostic('capability_missing'); }
    } catch { diagnostic('broker_transport_unavailable'); }
  }
  if (askpassPrompt) {
    // Without an answer, Git fails as it did before.
    const token = connected ? env.PAPERCLIP_GIT_TOKEN : '';
    if (token && !/[\r\n]/.test(token)) process.stdout.write(token + '\n');
    else process.exitCode = 1;
    return;
  }
  const connectorTool = connected ? connectorRepositoryTool(process.argv.slice(2)) : null;
  if (connectorTool) {
    process.stderr.write("Paperclip: use the GitHub connection's " + connectorTool + " tool instead of gh repo " + process.argv[3] +
      ", so the connection's access rules apply. " + (connectorTool === 'fork_repository'
        ? 'Then clone the fork or add it as a git remote.' : 'Then add the repository as a git remote and push.') + '\n');
    process.exitCode = 1;
    return;
  }
  // Only this invocation and its children inherit the captured credential.
  // A local operation holds none, so only its askpass prompts may run the launcher again.
  env.PAPERCLIP_GITHUB_OPERATION_ACTIVE = localOperation ? 'local' : '1';
  // Its Git children use the real binary, so steering cannot split a gh operation.
  env.PATH = originalPath.join(path.delimiter);
  // Nested shell aliases must not reload the parent launcher profile and
  // recapture a newer identity. All ordinary descendants stay in this operation.
  env.ZDOTDIR = configDirectory;
  env.BASH_ENV = '/dev/null';
  env.GIT_SSH_COMMAND = 'ssh -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -o IdentityFile=none -o BatchMode=yes';
  const child = spawn(executable, process.argv.slice(2), { env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.once('error', () => { process.stderr.write('Paperclip: GitHub command could not start.\n'); process.exitCode = 1; });
  child.once('exit', (code, signal) => { closeAskpass(); process.exitCode = code === null ? 128 : code; });
}
main().catch(() => { process.stderr.write('Paperclip: GitHub launcher_setup_failed.\n'); process.exitCode = 1; });
`;
}

/** Override inherited credentials even when adapters merge the host environment later. */
export function githubBrokerEnvironment(input: Record<string, unknown>, broker: { url: string; token: string }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) if (typeof value === "string") env[key] = value;
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "PAPERCLIP_GIT_TOKEN", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_CONFIG_COUNT", "PAPERCLIP_GITHUB_OPERATION_ACTIVE"]) env[key] = "";
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) env[key] = "";
  }
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GH_PROMPT_DISABLED = "1";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  env.GIT_SSH_COMMAND = "ssh -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -o IdentityFile=none -o BatchMode=yes";
  env.SSH_AUTH_SOCK = "";
  env.PAPERCLIP_GITHUB_BROKER_URL = broker.url;
  env.PAPERCLIP_GITHUB_BROKER_TOKEN = broker.token;
  return env;
}
