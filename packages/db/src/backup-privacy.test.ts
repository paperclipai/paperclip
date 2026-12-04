import { readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";
import { withPrivatePgPass } from "./backup-pgpass.js";
afterEach(() => vi.unstubAllEnvs());
describe("private libpq credentials", () => {
  it("keeps passwords out of argv and environment, then removes the file", async () => {
    vi.stubEnv("PGPASSWORD", "unrelated-fixture"); vi.stubEnv("PGPASSFILE", "/unused/fixture");
    let filename = "";
    await withPrivatePgPass(`postgres://test:${encodeURIComponent("fixture:pass\\word")}@localhost/test`, async (url, env) => {
      expect(new URL(url).password).toBe(""); expect(env.PGPASSWORD).toBeUndefined();
      filename = env.PGPASSFILE!; expect(filename).not.toBe("/unused/fixture");
      expect(await readFile(filename, "utf8")).toBe("*:*:*:*:fixture\\:pass\\\\word\n");
      expect((await stat(filename)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(filename))).mode & 0o777).toBe(0o700);
    });
    await expect(stat(filename)).rejects.toMatchObject({ code: "ENOENT" });
    expect(process.env.PGPASSWORD).toBe("unrelated-fixture");
  });
  it("cleans up on failure and strips inherited credentials without a URL password", async () => {
    vi.stubEnv("PGPASSWORD", "unrelated-fixture"); vi.stubEnv("PGPASSFILE", "/unused/fixture");
    let filename = "";
    await expect(withPrivatePgPass("postgres://test@localhost/test", async (_url, env) => {
      expect(env.PGPASSWORD).toBeUndefined(); filename = env.PGPASSFILE!;
      expect(await readFile(filename, "utf8")).toBe(""); throw new Error("fixture failure");
    })).rejects.toThrow("fixture failure");
    await expect(stat(filename)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.each(["password=fixture", "passfile=fixture", "PaSsWoRd=fixture", "%70assword=fixture"])("rejects credential query override %s", async (query) => {
    const callback = vi.fn();
    await expect(withPrivatePgPass(`postgres://test@localhost/test?${query}`, callback)).rejects.toThrow("connection parameters");
    expect(callback).not.toHaveBeenCalled();
  });
  it.each(["line\nbreak", "line\rbreak", "null\0byte"])("rejects password record injection", async (password) => {
    await expect(withPrivatePgPass(`postgres://test:${encodeURIComponent(password)}@localhost/test`, vi.fn())).rejects.toThrow("password line");
  });
});
