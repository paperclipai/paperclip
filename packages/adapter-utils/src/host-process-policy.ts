export type HostProcessRestriction = () => boolean | Promise<boolean>;

export const HOST_PROCESS_RESTRICTED_CODE = "managed_sandbox_host_process_unavailable";

export class HostProcessRestrictedError extends Error {
  readonly code = HOST_PROCESS_RESTRICTED_CODE;
  constructor() {
    super("This instance runs agent commands only in the managed sandbox.");
    this.name = "HostProcessRestrictedError";
  }
}

let restriction: HostProcessRestriction | null = null;

export function setHostProcessRestriction(next: HostProcessRestriction | null): () => void {
  const previous = restriction;
  restriction = next;
  return () => { restriction = previous; };
}

export async function hostProcessesRestricted(): Promise<boolean> {
  return restriction ? await restriction() : false;
}

export async function serverEnvironmentForRuns(): Promise<NodeJS.ProcessEnv> {
  return await hostProcessesRestricted() ? {} : process.env;
}

export async function assertHostProcessAllowed(): Promise<void> {
  if (await hostProcessesRestricted()) throw new HostProcessRestrictedError();
}
