import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export type Row = Record<string, any>;

export function evalPassword(directory: string) {
  const file = path.join(directory, ".password");
  if (!existsSync(file)) writeFileSync(file, randomBytes(24).toString("hex"), { mode: 0o600 });
  return readFileSync(file, "utf8").trim();
}

export class Session {
  private cookie = "";
  constructor(readonly baseUrl: string, readonly name: string, private readonly password: string) {
    if (!["127.0.0.1", "localhost", "::1"].includes(new URL(baseUrl).hostname)) throw new Error("Project chat evals only run against a local instance");
  }
  private async send(method: string, path: string, body?: unknown) {
    const response = await fetch(`${this.baseUrl}/api${path}`, {
      method, headers: { "content-type": "application/json", origin: this.baseUrl, cookie: this.cookie },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
    });
    const cookies = response.headers.getSetCookie().map(cookie => cookie.split(";")[0]!);
    if (cookies.length) this.cookie = cookies.join("; ");
    return response;
  }
  async call<T = Row>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.send(method, path, body);
    if (!response.ok) {
      const detail = path.endsWith("/secrets") ? "" : `: ${(await response.text()).slice(0, 400)}`;
      throw new Error(`${method} ${path} returned ${response.status}${detail}`);
    }
    return response.status === 204 ? undefined as T : await response.json() as T;
  }
  get<T = Row>(path: string) { return this.call<T>("GET", path); }
  post<T = Row>(path: string, body: unknown = {}) { return this.call<T>("POST", path, body); }
  async signIn() {
    const email = `${this.name.toLowerCase()}@project-chat-eval.local`;
    const known = await this.send("POST", "/auth/sign-in/email", { email, password: this.password });
    if (!known.ok) await this.post("/auth/sign-up/email", { name: this.name, email, password: this.password });
  }
  accept(token: string) { return this.post(`/invites/${token}/accept`, { requestType: "human" }); }
}
