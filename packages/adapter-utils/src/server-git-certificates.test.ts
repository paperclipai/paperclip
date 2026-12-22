import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { createServer, type Server } from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { withRepositoryNotices } from "./server-git.js";
import { withServerGitNetwork } from "./server-git-network.js";

const run = promisify(execFile);
const ACCESS = "Authorization: Basic made-up";
const plainEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: "0" };
let home: string;
let repository: string;
let certificate: string;
let authorities: string;
let asked: Server;
let address: string;
let received: number;
let endRestriction: () => void;

beforeAll(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "server-git-certificates-")));
  certificate = path.join(home, "certificate.pem");
  const key = path.join(home, "made-up.pem");
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", certificate]);
  authorities = path.join(home, "authorities");
  await fs.mkdir(authorities);
  const hash = (await run("openssl", ["x509", "-hash", "-noout", "-in", certificate])).stdout.trim();
  await fs.copyFile(certificate, path.join(authorities, `${hash}.0`));
  asked = createServer({ key: await fs.readFile(key), cert: await fs.readFile(certificate) }, (request, response) => {
    if (request.headers.authorization === "Basic made-up") received += 1;
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => asked.listen(0, "localhost", resolve));
  address = `https://localhost:${(asked.address() as { port: number }).port}`;
}, 60_000);
afterAll(async () => {
  asked.closeAllConnections();
  await new Promise((resolve) => asked.close(resolve));
  await fs.rm(home, { recursive: true, force: true });
});
beforeEach(async () => {
  received = 0;
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  repository = path.join(home, "instances/default/projects/company-a/project/repo");
  await fs.mkdir(repository, { recursive: true });
  await run("git", ["init", "-q", repository], { env: plainEnv });
  await run("git", ["-C", repository, "remote", "add", "origin", `${address}/repo.git`], { env: plainEnv });
  endRestriction = setHostProcessRestriction(() => true);
});
afterEach(async () => {
  endRestriction();
  vi.unstubAllEnvs();
  await fs.rm(repository, { recursive: true, force: true });
});

const fetchArgs = () => ["-C", repository, "-c", `http.extraHeader=${ACCESS}`, "fetch", "origin"];
const ordinary = () => run("git", fetchArgs(), { env: plainEnv }).catch(() => {});
const byServer = (env: NodeJS.ProcessEnv = plainEnv) => withRepositoryNotices(() => {}, () => withServerGitNetwork({ args: fetchArgs(), env }, (args, prepared) => run("git", args, { env: prepared }))).catch((error: Error) => error.message);

it("the server does not accept this certificate without a setting", async () => {
  await ordinary();
  expect(received).toBe(0);
});

const worksWith = async () => /openssl|gnutls/i.test((await run("git", ["version", "--build-options"])).stdout);

it.each([
  ["http.sslVerify", () => "false"],
  ["http.<address>.sslVerify", () => "false"],
  ["http.sslCAInfo", () => certificate],
  ["http.<address>.sslCAInfo", () => certificate],
  ["http.sslCAPath", () => authorities],
])("does not send access to a server that only the repository's setting %s trusts", async (key, value) => {
  await run("git", ["-C", repository, "config", key.replace("<address>", `${address}/`), value()], { env: plainEnv });
  await ordinary();
  if (key !== "http.sslCAPath" || await worksWith()) expect(received).toBeGreaterThan(0);
  received = 0;
  expect(await byServer()).toMatch(/certificate/i);
  expect(received).toBe(0);
});

it("uses the certificates that the operator trusts, whatever the repository says", async () => {
  for (const [key, value] of [["http.sslCAInfo", "/made-up"], ["http.sslCert", "/made-up"], ["http.sslKey", "/made-up"], [`http.${address}/.sslCert`, "/made-up"], ["http.proxySSLCAInfo", "/made-up"]]) {
    await run("git", ["-C", repository, "config", key!, value!], { env: plainEnv });
  }
  await byServer({ ...plainEnv, GIT_SSL_CAINFO: certificate });
  expect(received).toBeGreaterThan(0);
});
