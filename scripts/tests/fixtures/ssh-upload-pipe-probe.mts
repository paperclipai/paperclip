import { syncDirectoryToSsh, prepareWorkspaceForSshExecution } from '../../../packages/adapter-utils/src/ssh.ts';
const [mode, dir, progress, expected] = process.argv.slice(2);
const spec = { host: 'fixture.invalid', port: 22, username: 'fixture', remoteWorkspacePath: '/fixture', remoteCwd: '/fixture', privateKey: null, knownHosts: null, strictHostKeyChecking: true };
let result = 'success';
try {
  const input = { spec, localDir: dir, remoteDir: '/fixture', ...(progress === 'yes' ? { onProgress: async () => {} } : {}) };
  if (mode === 'bundle') await prepareWorkspaceForSshExecution(input);
  else await syncDirectoryToSsh(input);
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  result = code === 'EPIPE' || code === 'ECONNRESET' ? 'pipe_rejected' : 'other_rejected';
}
// A late unhandled stdin error must also be observed before declaring success.
await new Promise(resolve => setTimeout(resolve, 150));
console.log(JSON.stringify({ result, expected, alive: true }));
if (expected === 'success' ? result !== 'success' : result !== 'pipe_rejected') process.exitCode = 2;
