export class CliServerStartupError extends Error {
  constructor(
    stdout: string,
    readonly stderr: string,
    readonly exitCode: number | null,
  ) {
    super(`paperclipai run exited before healthcheck succeeded.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }
}

export async function retryCliServerStartup<T>(startAttempt: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await startAttempt();
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof CliServerStartupError) ||
        error.exitCode !== 1 ||
        !/^(?:Error: )?listen EADDRINUSE: address already in use /m.test(error.stderr)
      ) {
        throw error;
      }
      console.warn(`CLI test server bind collision; starting attempt ${attempt + 1} of 3`);
    }
  }
}
