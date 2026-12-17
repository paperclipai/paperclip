import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatReport, loadToken, parseArgs, resolveAuthStorePath } from "./tool-timing-report.mjs";

test("resolves the CLI auth store with the CLI's precedence", () => {
  assert.equal(resolveAuthStorePath({ PAPERCLIP_AUTH_STORE: "/tmp/store.json", PAPERCLIP_HOME: "/tmp/home" }), path.resolve("/tmp/store.json"));
  assert.equal(resolveAuthStorePath({ PAPERCLIP_HOME: "/tmp/home" }), path.join("/tmp/home", "auth.json"));
  assert.equal(resolveAuthStorePath({}), path.join(os.homedir(), ".paperclip", "auth.json"));
});

test("loads the token for the API origin, preferring PAPERCLIP_API_KEY", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-timing-auth-"));
  const store = path.join(dir, "auth.json");
  fs.writeFileSync(store, JSON.stringify({ credentials: {
    a: { apiBase: "https://other.example", token: "other" },
    b: { apiBase: "http://localhost:3100", token: "local" },
  } }));
  try {
    assert.equal(loadToken("http://localhost:3100", { PAPERCLIP_AUTH_STORE: store }), "local");
    assert.equal(loadToken("http://localhost:3100", { PAPERCLIP_AUTH_STORE: store, PAPERCLIP_API_KEY: "env" }), "env");
    assert.equal(loadToken("https://missing.example", { PAPERCLIP_AUTH_STORE: store }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parses arguments and formats a table", () => {
  assert.deepEqual(parseArgs(["--company", "c", "--since-hours", "6", "--json"]), { sinceHours: 6, json: true, companyId: "c" });
  assert.throws(() => parseArgs(["--since-hours", "0"]), /since-hours/);
  const table = formatReport({ companyId: "c", sinceHours: 24, since: "s", totals: { calls: 3, failed: 1, totalMs: 600 }, operations: [
    { operation: "call_assigned_tool", calls: 3, failed: 1, errorRate: 0.3333, p50Ms: 200, p95Ms: 290, avgMs: 200, minMs: 100, maxMs: 300, totalMs: 600 },
  ] });
  assert.match(table, /call_assigned_tool\s+3\s+1\s+33\.3\s+200\s+290\s+200\s+100\s+300\s+600/);
});
