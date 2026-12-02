import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { buildLocalProcessSandboxSpawnTarget } from "./local-process-sandbox.js";

const exec = promisify(execFile);
it.runIf(Boolean(process.env.PAPERCLIP_TEST_BWRAP))("masks controller sources after overlapping binds and hides parent processes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "private-boundary-"));
  try {
    const privateSource = path.join(root, "private");
    await fs.mkdir(privateSource);
    await fs.writeFile(path.join(privateSource, "fixture"), "synthetic controller secret");
    const target = await buildLocalProcessSandboxSpawnTarget({
      executable: process.execPath,
      args: ["-e", `const fs=require('fs');let denied=false;try{fs.readFileSync('/run/paperclip-private/fixture')}catch(e){denied=e.code==='ENOENT'}fs.writeFileSync('own-file','ok');console.log(JSON.stringify({denied,workspace:fs.readFileSync('own-file','utf8')==='ok',pid:process.pid}));`],
      cwd: root,
      options: { workspaceDir: root, protectServerPrivatePaths: true },
    });
    const mask = target.args.lastIndexOf("--tmpfs");
    expect(target.args.slice(mask, mask + 2)).toEqual(["--tmpfs", "/run/paperclip-private"]);
    // Simulate an overlapping mount before the final mandatory mask.
    const exposed = [...target.args];
    exposed.splice(mask, 0, "--ro-bind", privateSource, "/run/paperclip-private");
    const { stdout } = await exec(target.command, exposed, { cwd: target.cwd, env: { PATH: process.env.PATH } });
    const probe = JSON.parse(stdout);
    expect(probe.denied).toBe(true);
    expect(probe.workspace).toBe(true);
    expect(probe.pid).toBeLessThan(10);
    // Control proves the same synthetic source is readable without the mask.
    exposed.splice(mask + 3, 2);
    const control = await exec(target.command, exposed, { cwd: target.cwd, env: { PATH: process.env.PATH } });
    expect(JSON.parse(control.stdout).denied).toBe(false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
