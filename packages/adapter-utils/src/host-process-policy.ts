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

function cloudManagedFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  const present = (value: string | undefined) => typeof value === "string" && value.trim().length > 0;
  return present(env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN)
    || present(env.PAPERCLIP_CLOUD_TENANT_STACK_TOKEN)
    || env.PAPERCLIP_MANAGED_CONFIG !== undefined;
}

export function setHostProcessRestriction(next: HostProcessRestriction | null): () => void {
  const previous = restriction;
  restriction = next;
  return () => { restriction = previous; };
}

export async function hostProcessesRestricted(): Promise<boolean> {
  return restriction ? await restriction() : cloudManagedFromEnv();
}

export async function assertHostProcessAllowed(): Promise<void> {
  if (await hostProcessesRestricted()) throw new HostProcessRestrictedError();
}
