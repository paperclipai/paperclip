export type Row = Record<string, any>;

/** The board API of a local instance in trusted mode, as the person uses it. */
export class Board {
  constructor(readonly baseUrl: string) {
    const host = new URL(baseUrl).hostname;
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("Coordinator evals only run against a local instance");
  }
  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}/api${path}`, {
      method, headers: { "content-type": "application/json", origin: this.baseUrl },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      const detail = path.endsWith("/secrets") ? "" : `: ${(await response.text()).slice(0, 400)}`;
      throw Object.assign(new Error(`${method} ${path} returned ${response.status}${detail}`), { status: response.status });
    }
    return response.status === 204 ? undefined as T : await response.json() as T;
  }
  async upload(path: string, file: { name: string; text: string }): Promise<Row> {
    const form = new FormData();
    form.set("file", new Blob([file.text], { type: "text/csv" }), file.name);
    const response = await fetch(`${this.baseUrl}/api${path}`, { method: "POST", headers: { origin: this.baseUrl }, body: form, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`POST ${path} returned ${response.status}: ${(await response.text()).slice(0, 400)}`);
    return await response.json() as Row;
  }
  get<T = Row>(path: string) { return this.call<T>("GET", path); }
  post<T = Row>(path: string, body: unknown = {}) { return this.call<T>("POST", path, body); }
  put<T = Row>(path: string, body: unknown) { return this.call<T>("PUT", path, body); }
  patch<T = Row>(path: string, body: unknown) { return this.call<T>("PATCH", path, body); }
  /** Null where this build does not have the route yet, so one suite runs on both builds. */
  async optional<T = Row>(path: string): Promise<T | null> {
    try { return await this.get<T>(path); } catch (error) {
      if ([400, 404].includes((error as { status?: number }).status ?? 0)) return null;
      throw error;
    }
  }
}
