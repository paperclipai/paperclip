// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
  ANALYTICS_WORK_CONTENT_CLASS,
  REPLAY_WORK_CONTENT_ATTRIBUTE,
  cutKeepsRedaction,
  redactReplaySecrets,
} from "./privacy";
import { recordedTextOf, stars } from "./replay-recording.test-utils";

// What `redactReplaySecrets` masks inside text that replays otherwise show.
// Which elements are masked or shown at all is in `replay-masking.test.tsx`.
describe("secret redaction in session replay text", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("masks secrets inside visible work content", () => {
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      const work = (text: string) => `<div class="${ANALYTICS_WORK_CONTENT_CLASS}"><pre>${text}</pre></div>`;
      expect(recordedTextOf(work("OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234"), "OPENAI_API_KEY="))
        .toBe(`OPENAI_API_KEY=${stars("sk-proj-abcdefghijklmnop1234")}`);
      expect(recordedTextOf(work("Deploy the Q3 plan"), "Deploy the Q3 plan")).toBe("Deploy the Q3 plan");
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
    }
  });

  it.each([
    ["an OpenAI key", "key sk-proj-abcdefghijklmnop1234 here", "sk-proj-abcdefghijklmnop1234"],
    ["an Anthropic key", "sk-ant-api03-AbCdEfGhIjKlMnOpQr", "sk-ant-api03-AbCdEfGhIjKlMnOpQr"],
    ["a GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
    ["a Slack token", "xoxb-123456789012-abcdefABCDEF", "xoxb-123456789012-abcdefABCDEF"],
    ["an AWS key id", "id AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"],
    ["a Google API key", "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q", "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"],
    ["a JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh1234", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh1234"],
    ["an env assignment", "DATABASE_PASSWORD=hunter2", "hunter2"],
    ["a JSON field", "\"apiKey\": \"abc123secret\"", "abc123secret"],
    ["a YAML field", "client_secret: s3cr3t-value", "s3cr3t-value"],
    ["a quoted password with spaces", "password=\"correct horse battery staple\"", "correct horse battery staple"],
    ["a single-quoted secret with punctuation", "secret: 'p@ss, word; 42!'", "p@ss, word; 42!"],
    ["an unquoted YAML password with spaces", "password: correct horse battery staple", "correct horse battery staple"],
    ["a quoted value with an escaped quote", "\"token\": \"ab\\\"cd ef\"", "ab\\\"cd ef"],
    ["a bearer header", "Authorization: Bearer abcdef123456", "abcdef123456"],
    ["URL credentials", "postgres://admin:pa55word@db.internal:5432/app", "admin:pa55word"],
    ["a random token", "value Xk9pQ2mZ7rT4vB8nL3wY6sD1fH5jK0aC", "Xk9pQ2mZ7rT4vB8nL3wY6sD1fH5jK0aC"],
    ["a private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIBOg\n-----END RSA PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----\nMIIBOg\n-----END RSA PRIVATE KEY-----"],
  ])("redactReplaySecrets masks %s", (_label, input, secret) => {
    expect(redactReplaySecrets(input)).toBe(input.replace(secret, stars(secret)));
  });

  it("masks only the secret value in JSON, leaving the next field", () => {
    expect(redactReplaySecrets("{\"password\": \"correct horse\", \"title\": \"Q3 plan\"}"))
      .toBe("{\"password\": \"******* *****\", \"title\": \"Q3 plan\"}");
  });

  it("masks an unclosed quoted secret to the end of its line", () => {
    expect(redactReplaySecrets("password=\"correct horse\nnext line")).toBe("password=\"******* *****\nnext line");
  });

  it("masks a secret value longer than any length limit in full", () => {
    const hex = "0123456789abcdef".repeat(400);
    expect(redactReplaySecrets(`COOKIE=${hex}`)).toBe(`COOKIE=${stars(hex)}`);
    expect(redactReplaySecrets(`"cookie": "${hex}", "title": "Q3"`)).toBe(`"cookie": "${stars(hex)}", "title": "Q3"`);
  });

  it("masks secrets behind long names, after other assignments, and long URL passwords", () => {
    const longName = `${"SERVICE_".repeat(12)}PASSWORD`;
    expect(redactReplaySecrets(`${longName}=hunter2`)).toBe(`${longName}=*******`);
    expect(redactReplaySecrets("user=bob password=hunter2")).toBe("user=bob password=*******");
    const longPassword = "p".repeat(400);
    expect(redactReplaySecrets(`postgres://admin:${longPassword}@db:5432/app`))
      .toBe(`postgres://${stars(`admin:${longPassword}`)}@db:5432/app`);
    const longFlag = `--${"service-".repeat(500)}password`;
    expect(redactReplaySecrets(`${longFlag} hunter2 --region us`)).toBe(`${longFlag} ******* --region us`);
  });

  it.each([
    ["a spaced label", "API key: 8f3a9c2e41b7d605", "8f3a9c2e41b7d605"],
    ["a spaced label after other words", "The staging private key: 8f3a9c2e41b7d605", "8f3a9c2e41b7d605"],
    ["a session id label", "Session ID: 9f8e7d6c5b4a", "9f8e7d6c5b4a"],
    ["a name that ends in key", "ENCRYPTION_KEY=0f1e2d3c4b5a", "0f1e2d3c4b5a"],
    ["a camel-case key name", "signingKey: 'left right'", "left right"],
    ["a short password name", "DB_PASS=hunter2", "hunter2"],
    ["a PIN", "PIN: 4821", "4821"],
    ["a passphrase", "passphrase: correct horse", "correct horse"],
    ["a bold Markdown label in a raw file", "**Password**: hunter2", "hunter2"],
    ["a command-line flag", "mysql --password hunter2 --host db", "hunter2"],
    ["a quoted command-line flag", "deploy --api-key \"left right\" --region us", "\"left right\""],
    ["a quoted flag value with escaped quotes", "mysql --password \"correct \\\"horse\\\" battery staple\" --host db", "\"correct \\\"horse\\\" battery staple\""],
    ["a single-quoted flag value with an escaped quote", "run --token 'it\\'s a secret' --dry-run", "'it\\'s a secret'"],
    ["a flag name with an underscore", "run --verbose --db_password hunter2 --host db", "hunter2"],
    ["an api_key flag", "deploy --api_key hunter2 --region us", "hunter2"],
    ["an access key flag", "sync --access_key hunter2 --bucket logs", "hunter2"],
    ["a private key flag", "sign --private-key hunter2 --out file", "hunter2"],
    ["a bare key flag", "decrypt --key hunter2 --in file", "hunter2"],
    ["an auth flag", "call --auth hunter2 --json", "hunter2"],
    ["a password flag after a flag that takes no value", "mongod --auth --tlsCertificateKeyFilePassword hunter2", "hunter2"],
    ["a password flag after two flags that take no value", "run --token --auth --db-password hunter2 --host db", "hunter2"],
    ["a quoted value that starts with two hyphens", "run --password \"--hunter2\" --host db", "\"--hunter2\""],
  ])("redactReplaySecrets masks %s", (_label, input, secret) => {
    expect(redactReplaySecrets(input)).toBe(input.replace(secret, stars(secret)));
  });

  it("redacts a large text node quickly", () => {
    // rrweb calls this for every recorded text node, so it must stay linear.
    const inputs = [
      "tokentoken".repeat(20_000),
      "a".repeat(200_000),
      "password_".repeat(20_000) + "=x",
      "https://" + "a:".repeat(50_000),
      ("const value = computeTotal(lineItems); // TODO token budget\n").repeat(3_000),
      "password=\"" + "\\a".repeat(100_000),
      "secret: " + "x".repeat(200_000),
    ];
    const started = performance.now();
    for (const input of inputs) redactReplaySecrets(input);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it.each([
    "Ship the Q3 launch plan by Friday",
    "commit 3f786850e387550fdab836ed7e6dc881de23001b",
    "id 123e4567-e89b-12d3-a456-426614174000",
    "The token budget was 4k per run.",
    "See https://github.com/paperclipai/paperclip/pull/22820",
    "Key findings: revenue grew 12% in Q3",
    "Pass rate: 98% across the suite",
    "Keyboard shortcut: Ctrl+K",
    "OAuth: enabled for every workspace",
    "Next step: run pnpm verify --full",
    "Run it with --keyboard us --verbose --region eu",
    "git log --author ana --oneline",
    "mongod --auth --port 27017",
  ])("redactReplaySecrets leaves ordinary text alone: %s", (input) => {
    expect(redactReplaySecrets(input)).toBe(input);
  });

  it("says when a cut changes what the redaction masks before it", () => {
    const lead = "Rotate the deploy credential before Friday. ";
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    // The cut leaves `ghp_abcdef`, too short to match the GitHub format.
    expect(cutKeepsRedaction(`${lead}${token} done`, lead.length + 10)).toBe(false);
    // A credential that ends before the cut is masked either way.
    expect(cutKeepsRedaction(`${lead}${token} and then tell the team`, lead.length + token.length + 8)).toBe(true);
    expect(cutKeepsRedaction(`${lead}No credential in this text at all.`, lead.length + 5)).toBe(true);
    expect(cutKeepsRedaction("short", 4_000)).toBe(true);
  });

  it("redacts an adversarial run of hyphens without stalling the recorder", () => {
    const prefix = "-".repeat(512 * 1024);
    const input = `${prefix}\nmysql --password hunter2 --host db`;
    const started = performance.now();
    expect(redactReplaySecrets(input)).toBe(`${prefix}\nmysql --password ******* --host db`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
