import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Keep libpq credentials out of process arguments and password environment values.
 * The callback must wait for its child to exit before the private file is removed. */
export async function withPrivatePgPass<T>(
  connectionString: string,
  run: (url: string, env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const url = new URL(connectionString);
  const password = decodeURIComponent(url.password);
  url.password = "";
  for (const key of url.searchParams.keys()) {
    if (/password|passfile/i.test(key)) {
      throw new Error("Password connection parameters are not supported; use URL userinfo");
    }
  }
  if (/[\r\n\0]/.test(password)) throw new Error("Invalid database password line");
  const env = { ...process.env };
  delete env.PGPASSWORD;
  delete env.PGPASSFILE;
  const dir = await mkdtemp(join(tmpdir(), "paperclip-pgpass-"));
  try {
    const escape = (value: string) => value.replaceAll("\\", "\\\\").replaceAll(":", "\\:");
    const passfile = join(dir, "pgpass");
    // A per-child private file also supports libpq multi-host connections.
    // An empty file prevents fallback to another process's credential file.
    await writeFile(passfile, password ? `*:*:*:*:${escape(password)}\n` : "", { mode: 0o600, flag: "wx" });
    env.PGPASSFILE = passfile;
    return await run(url.toString(), env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
