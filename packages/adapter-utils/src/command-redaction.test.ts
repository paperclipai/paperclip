import { describe, expect, it } from "vitest";

describe("explicit diagnostic credential forms", () => {
  it("masks suffixed CLI options and encoded JSON headers with whitespace", () => {
    const jwt = `${Buffer.from(' {"alg":"HS256","typ":"JWT"}').toString("base64url")}.abcdefghijk.abcdefghijkl`;
    expect(redactCommandText("tool --api-key-prod sensitivevalue --token-policy readable"))
      .not.toContain("sensitivevalue");
    expect(redactCommandText(`provider ${jwt}`)).not.toContain(jwt);
    expect(redactCommandText("plan.security.credentials.md")).toBe("plan.security.credentials.md");
  });
});
import {
  REDACTED_COMMAND_TEXT_VALUE,
  collectDiagnosticEnvironmentSecrets,
  collectHostEnvironmentTokenSecrets,
  looksLikeCredentialJwt,
  redactDiagnosticText,
  redactCommandText,
} from "./command-redaction.js";
import { redactCommandTextForLogs } from "./server-utils.js";

describe("looksLikeCredentialJwt", () => {
  it("recognizes encoded headers even with short payloads and signatures", () => {
    const header = Buffer.from('{"alg":"HS256"}').toString("base64url");
    expect(looksLikeCredentialJwt(`${header}.e30.c2ln`)).toBe(true);
  });

  it("recognizes direct-encryption JWTs with an empty encrypted-key segment", () => {
    const header = Buffer.from('{"alg":"dir","enc":"A256GCM"}').toString("base64url");
    expect(looksLikeCredentialJwt(`${header}..abcdefghijk.abcdefghijkl.abcdefghijk`)).toBe(true);
  });

  it.each([
    "eyJ..signature",
    "eyJ.key..ciphertext.tag",
    "eyJ.key.iv..tag",
    "eyJ.key.iv.ciphertext.",
  ])("rejects empty segments outside the JWE encrypted key: %s", (input) => {
    expect(looksLikeCredentialJwt(input)).toBe(false);
  });

  it.each([
    "api.openai.com",
    "agents.staging.example.com",
    "deployment.credentials.example.md",
    "paperclip.native-model-envelope.v3",
  ])("rejects public dotted identifiers: %s", (input) => {
    expect(looksLikeCredentialJwt(input)).toBe(false);
  });
});

describe("redactDiagnosticText", () => {
  it("preserves credential metadata and dotted identifiers", () => {
    for (const text of [
      '"tokenBudget":4000 --token-budget 4000 SECRET_STORAGE=vault',
      '{"credentialHandling":"harness","authorizationRequired":true}',
      "executor.customTools.integrations.list deployment.credentials.example.md api.openai.com",
      "Use a private key and secret manager with credential handling.",
      "Use bearer tokens and bearer authentication.",
    ]) expect(redactDiagnosticText(text)).toBe(text);
  });

  it("redacts a JSON secret field value", () => {
    const input = '{"token":"opaque-value","status":"error"}';
    const output = redactDiagnosticText(input);
    expect(output).not.toContain("opaque-value");
    expect(output).toContain(`"token":"${REDACTED_COMMAND_TEXT_VALUE}"`);
    // The non-secret field keeps its value.
    expect(output).toContain('"status":"error"');
  });

  it("redacts an api_key JSON field with whitespace around the colon", () => {
    const input = '{ "api_key" : "sk-secret-123" }';
    const output = redactDiagnosticText(input);
    expect(output).not.toContain("sk-secret-123");
    expect(output).toContain(REDACTED_COMMAND_TEXT_VALUE);
  });

  it("redacts an escaped-JSON secret field value", () => {
    // A diagnostic can carry a JSON string, so the double quotes appear as `\"`.
    const input = '{\\"token\\":\\"opaque-value\\"}';
    const output = redactDiagnosticText(input);
    expect(output).not.toContain("opaque-value");
    expect(output).toContain(
      `\\"token\\":\\"${REDACTED_COMMAND_TEXT_VALUE}\\"`,
    );
  });

  it("still redacts a shell KEY=value secret", () => {
    const input = "ANTHROPIC_API_KEY=super-secret-value claude --print";
    const output = redactDiagnosticText(input);
    expect(output).not.toContain("super-secret-value");
    expect(output).toContain(REDACTED_COMMAND_TEXT_VALUE);
  });

  it("redacts an escaped quoted assignment across a literal newline", () => {
    const input = String.raw`authorization=\"Bearer first-line
second-line\" status=401`;
    const expected = String.raw`authorization=\"***REDACTED***\" status=401`;
    const output = redactDiagnosticText(input);
    expect(output).toBe(expected);
    expect(redactDiagnosticText(output)).toBe(expected);
  });

  it("keeps non-secret text and non-secret JSON fields intact", () => {
    const input = '{"status":"ok","message":"probe finished"}';
    expect(redactDiagnosticText(input)).toBe(input);
  });

  it("redacts the secret but keeps a non-secret marker in the same string", () => {
    const input = 'DIAGMARKER1234 said {"authorization":"Bearer opaque"}';
    const output = redactDiagnosticText(input);
    expect(output).toContain("DIAGMARKER1234");
    expect(output).not.toContain("opaque");
  });

  it("redacts a JSON secret value that contains an escaped quote", () => {
    // The value holds an escaped quote, so a naive matcher stops at the `\"` and
    // leaves the rest of the credential. The marker sits after the escaped quote.
    const input = '{"token":"pre\\"MARKERQUOTE_A"}';
    const output = redactDiagnosticText(input);
    expect(output).not.toContain("MARKERQUOTE_A");
    expect(output).toContain(`"token":"${REDACTED_COMMAND_TEXT_VALUE}"`);
  });

  it("redacts a JSON secret value that contains an escaped backslash", () => {
    const input = '{"secret":"pre\\\\MARKERBACKSLASH_A"}';
    const output = redactDiagnosticText(input);
    expect(output).not.toContain("MARKERBACKSLASH_A");
    expect(output).toContain(`"secret":"${REDACTED_COMMAND_TEXT_VALUE}"`);
  });

  it("redacts an escaped-JSON secret value that contains an escaped quote", () => {
    // A diagnostic can carry a serialized JSON string, so the whole JSON is
    // escaped a second time. The inner value still holds an escaped quote.
    const innerJson = '{"token":"pre\\"MARKERQUOTE_B"}';
    const input = JSON.stringify(innerJson);
    const output = redactDiagnosticText(input);
    expect(output).not.toContain("MARKERQUOTE_B");
    expect(output).toContain(REDACTED_COMMAND_TEXT_VALUE);
  });

  it("redacts an escaped-JSON secret value that contains an escaped backslash", () => {
    const innerJson = '{"password":"pre\\\\MARKERBACKSLASH_B"}';
    const input = JSON.stringify(innerJson);
    const output = redactDiagnosticText(input);
    expect(output).not.toContain("MARKERBACKSLASH_B");
    expect(output).toContain(REDACTED_COMMAND_TEXT_VALUE);
  });
});

describe("redactCommandText on long runs", () => {
  const jwt =
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

  function redactWithinTimeBudget(input: string) {
    const startedAt = performance.now();
    const output = redactCommandText(input);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    return output;
  }

  it("keeps redacting options, assignments, and tokens inside dash-separated runs", () => {
    const cases = [
      ["x--token flag-secret", `x--token ${REDACTED_COMMAND_TEXT_VALUE}`],
      ["--x--token flag-secret", `--x--token ${REDACTED_COMMAND_TEXT_VALUE}`],
      [
        "a-b--api-key=assigned-secret --password 'quoted-secret'",
        `a-b--api-key=${REDACTED_COMMAND_TEXT_VALUE} --password '${REDACTED_COMMAND_TEXT_VALUE}'`,
      ],
      ["prefix-MY_API_KEY=env-secret", `prefix-MY_API_KEY=${REDACTED_COMMAND_TEXT_VALUE}`],
      [`--${jwt}`, `--${REDACTED_COMMAND_TEXT_VALUE}`],
      [`session=${jwt}`, `session=${REDACTED_COMMAND_TEXT_VALUE}`],
      ["my-token is here", "my-token is here"],
    ];

    for (const [input, expected] of cases) {
      expect(redactCommandText(input)).toBe(expected);
    }
  });

  it("scans long letter/digit and dash-separated runs in linear time", () => {
    const base64Url = Buffer.from(Array.from({ length: 90_000 }, (_, index) => (index * 7919) % 256)).toString("base64url");
    for (const run of ["a".repeat(120_000), "a-".repeat(60_000), "a--".repeat(40_000), base64Url]) {
      expect(redactWithinTimeBudget(`${run} --token run-secret`)).toBe(`${run} --token ${REDACTED_COMMAND_TEXT_VALUE}`);
      expect(redactWithinTimeBudget(`${run}--token run-secret`)).toBe(`${run}--token ${REDACTED_COMMAND_TEXT_VALUE}`);
    }
  });
});


describe("diagnostic environment secret selection", () => {
  it("does not infer secrets from ordinary configuration values", () => {
    expect(collectDiagnosticEnvironmentSecrets({
      FEATURE_FLAG: "1", WORKER_COUNT: "2", MODE: "safe", REGION: "us-east-1",
      NODE_ENV: "production", HOME: "/home/operator", PORT: "3100", MAX_TOKENS: "4096",
      PUBLIC_KEY_PATH: "/workspace/key.pem", KEYBOARD_LAYOUT: "us",
      SORT_KEY: "created_at", CACHE_KEY: "cache-v1", ROUTING_KEY: "jobs",
      PARTITION_KEY: "tenant_id", IDEMPOTENCY_KEY: "operation-123", PUBLIC_KEY: "public-material",
    })).toEqual([]);
  });

  it.each(["API_KEY", "KEY", "ACCESS_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID",
    "CLIENT_SECRET", "PASSWORD", "AUTHORIZATION", "PRIVATE_KEY", "API_KEY_PRODUCTION", "AWS_BEARER_TOKEN_BEDROCK"])(
    "keeps short credentials private under %s", key => {
      expect(collectDiagnosticEnvironmentSecrets({ [key]: "1" })).toEqual(["1"]);
    },
  );

  it("recognizes credential content and declared bindings under arbitrary names", () => {
    const jwt = `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.e30.c2ln`;
    const pem = "-----BEGIN PRIVATE KEY-----\nprivate-canary\n-----END PRIVATE KEY-----";
    const key = "sk-fixturecredential12345";
    const selected = collectDiagnosticEnvironmentSecrets({ A: jwt, B: pem, C: key, D: "safe", FEATURE_FLAG: "false" }, ["D"]);
    expect(new Set(selected)).toEqual(new Set([jwt, pem, key, "safe"]));
  });

  // Host env of a desktop agent session: short ordinary values under names
  // the allowlist does not know. Treating "vi" as a credential redacted it
  // inside "service" in Sentry reports.
  it("does not treat short or bare-number host process values under unknown names as credentials", () => {
    expect(collectDiagnosticEnvironmentSecrets({ CHILD_EDITOR: "vi", RUN_PHASE: "RUN", FEATURE_STATE: "off",
      SESSION_PID: "67591", XPC_FLAGS: "0x0", ASK_TOOL: "true", BATCH_SIZE: "8", LONG_NUMBER: "123456789012",
      CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH: "1" }, [], { hostProcess: true })).toEqual([]);
    // Credential names keep short values private, and long opaque values stay private.
    expect(collectDiagnosticEnvironmentSecrets({ AWS_ACCESS_KEY_ID: "1", CUSTOM_BINDING: "opaque-host-secret" }, [],
      { hostProcess: true }).sort()).toEqual(["1", "opaque-host-secret"]);
    // An agent's configured environment keeps the fail-closed rule.
    expect(collectDiagnosticEnvironmentSecrets({ CUSTOM_BINDING: "1" })).toEqual(["1"]);
  });

  it("keeps short host values private as whole tokens", () => {
    const env = { CHILD_EDITOR: "vi", OPAQUE_SHORT: "k9Q", RUN_PHASE: "RUN", FEATURE_STATE: "off", LEVEL: "2",
      SESSION_PID: "67591", LONG_SECRET: "opaque-host-secret", AWS_ACCESS_KEY_ID: "1" };
    // Substring-private values are not repeated; only flag values (booleans, 0, 1) are exempt.
    expect(collectHostEnvironmentTokenSecrets(env)).toEqual(["67591", "k9Q", "RUN", "vi", "2"]);
    expect(collectHostEnvironmentTokenSecrets({ SHORT_PIN: "482", COUNT_FLAG: "1", OFF_FLAG: "0", MODE_FLAG: "yes" })).toEqual(["482"]);
    expect(collectHostEnvironmentTokenSecrets(null)).toEqual([]);
  });

  it("keeps unknown opaque values private without declarations", () => {
    expect(collectDiagnosticEnvironmentSecrets({ CUSTOM_BINDING: "opaque-host-secret" })).toEqual(["opaque-host-secret"]);
  });

  it("does not exempt credentials on ordinary-setting names", () => {
    expect(collectDiagnosticEnvironmentSecrets({ SORT_KEY: "opaque-secret", FEATURE_FLAG: "1" }, ["SORT_KEY", "FEATURE_FLAG"]))
      .toEqual(["opaque-secret", "1"]);
  });

  it("extracts encoded URL passwords and deduplicates selected values", () => {
    const url = "postgres://user:private%20password@db.test/database";
    expect(new Set(collectDiagnosticEnvironmentSecrets({ DATABASE_URL: url, PASSWORD: "private password" })))
      .toEqual(new Set([url, "private%20password", "private password"]));
  });
});

describe("SigV4 presigned URLs", () => {
  const signature = "0123456789abcdef".repeat(4);
  const query = [
    "X-Amz-Algorithm=AWS4-HMAC-SHA256",
    "X-Amz-Content-Sha256=UNSIGNED-PAYLOAD",
    "X-Amz-Credential=ASIAEXAMPLEKEYID0001%2F20261118%2Fus-east-1%2Fs3%2Faws4_request",
    "X-Amz-Date=20261118T063600Z",
    "X-Amz-Expires=900",
    "X-Amz-Security-Token=IQoJb3JpZ2luEXAMPLESESSION%2Ftoken%2Bvalue%3D",
    `X-Amz-Signature=${signature}`,
    "X-Amz-SignedHeaders=host",
    "x-id=PutObject",
  ];
  const presignedUrl = `https://uploads-example.s3.us-east-1.amazonaws.com/receipts/r-1.pdf?${query.join("&")}`;
  const liveOpts = { preserveTransferCapabilities: true } as const;

  it("keeps an upload link from a JSON tool result, shell command, or markdown link usable when opted in", () => {
    const result = JSON.stringify({ receiptId: "r-1", uploadUrl: presignedUrl });
    expect(redactCommandText(result, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(result);
    expect(redactDiagnosticText(result, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(result);
    expect(redactCommandText(`curl -X PUT --upload-file r.pdf '${presignedUrl}'`, REDACTED_COMMAND_TEXT_VALUE, liveOpts))
      .toBe(`curl -X PUT --upload-file r.pdf '${presignedUrl}'`);
    expect(redactCommandText(`[upload receipt](${presignedUrl})`, REDACTED_COMMAND_TEXT_VALUE, liveOpts))
      .toBe(`[upload receipt](${presignedUrl})`);
  });

  it("keeps a link whose query separators are JSON-escaped or double-escaped when opted in", () => {
    const escaped = presignedUrl.replaceAll("&", "\\u0026");
    expect(redactCommandText(`{"uploadUrl":"${escaped}"}`, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(`{"uploadUrl":"${escaped}"}`);
    const doubleEscaped = presignedUrl.replaceAll("&", "\\\\u0026");
    expect(redactCommandText(`{\\"uploadUrl\\":\\"${doubleEscaped}\\"}`, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(`{\\"uploadUrl\\":\\"${doubleEscaped}\\"}`);
  });

  it("still redacts other secret parameters inside a presigned URL", () => {
    const url = presignedUrl.replace("&X-Amz-Signature", "&api_token=extra-secret&X-Amz-Signature");
    const output = redactCommandText(url, REDACTED_COMMAND_TEXT_VALUE, liveOpts);
    expect(output).not.toContain("extra-secret");
    expect(output).toContain("X-Amz-Credential=ASIAEXAMPLEKEYID0001");
  });

  it("still hides a presigned URL assigned to a secret name", () => {
    for (const input of [`UPLOAD_TOKEN=${presignedUrl}`, `tool --token ${presignedUrl}`]) {
      const output = redactCommandText(input, REDACTED_COMMAND_TEXT_VALUE, liveOpts);
      expect(output).not.toContain("X-Amz-Security-Token=IQoJ");
      expect(output).not.toContain(signature);
    }
    expect(redactDiagnosticText(JSON.stringify({ token: presignedUrl }), REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(
      `{"token":"${REDACTED_COMMAND_TEXT_VALUE}"}`,
    );
  });

  it("still redacts the credential parameters when the URL is not a complete SigV4 query or collides with placeholders", () => {
    const unsigned = presignedUrl.replace(`&X-Amz-Signature=${signature}`, "");
    expect(redactCommandText(unsigned, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain("X-Amz-Security-Token=IQoJ");
    const missingDate = presignedUrl.replace("&X-Amz-Date=20261118T063600Z", "");
    expect(redactCommandText(missingDate, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain("X-Amz-Security-Token=IQoJ");
    const missingSignedHeaders = presignedUrl.replace("&X-Amz-SignedHeaders=host", "");
    expect(redactCommandText(missingSignedHeaders, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain("X-Amz-Security-Token=IQoJ");
    const badScope = presignedUrl.replace(
      "X-Amz-Credential=ASIAEXAMPLEKEYID0001%2F20261118%2Fus-east-1%2Fs3%2Faws4_request",
      "X-Amz-Credential=not-a-sigv4-scope",
    );
    expect(redactCommandText(badScope, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain("not-a-sigv4-scope");
    const spoofed = `${presignedUrl} ${String.fromCharCode(0xe000)}0${String.fromCharCode(0xe001)}`;
    expect(redactCommandText(spoofed, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain("X-Amz-Security-Token=IQoJ");
  });

  it("still redacts standalone, percent-encoded, or malformed secrets smuggled inside SigV4 parameters", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const smuggledTokenValues = [
      ["sk", "smuggledsecret123456"].join("-"),
      "%73k-smuggledsecret123456",
      "sk%2Dsmuggledsecret123456",
      "%2573k-smuggledsecret123456",
      ["ghp", "smuggledtoken123456789012345"].join("_"),
      "ghp%5Fsmuggledtoken123456789012345",
      ["github", "pat", "smuggledtoken123456789012345"].join("_"),
      ["sk", "live", "smuggledstripekey12345678"].join("_"),
      "sk%5Flive%5Fsmuggledstripekey12345678",
      jwt,
      jwt.replaceAll(".", "%2E"),
      "Authorization%3A%20Bearer%20secretvalue",
      "%E0%A4%A",
    ];
    for (const badValue of smuggledTokenValues) {
      const url = presignedUrl.replace(
        "X-Amz-Security-Token=IQoJb3JpZ2luEXAMPLESESSION%2Ftoken%2Bvalue%3D",
        `X-Amz-Security-Token=${badValue}`,
      );
      expect(redactCommandText(url, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain(badValue);
    }

    for (const badKeyId of ["%73k-smuggledsecret123456", "ghp%5Fsmuggledtoken123456789012345", "%E0%A4%A"]) {
      const url = presignedUrl.replace(
        "X-Amz-Credential=ASIAEXAMPLEKEYID0001%2F20261118%2Fus-east-1%2Fs3%2Faws4_request",
        `X-Amz-Credential=${badKeyId}%2F20261118%2Fus-east-1%2Fs3%2Faws4_request`,
      );
      expect(redactCommandText(url, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain(badKeyId);
    }
  });

  it("still collects a SigV4 presigned URL as private in diagnostic environment secrets", () => {
    expect(collectDiagnosticEnvironmentSecrets({ PUBLIC_KEY: presignedUrl })).toEqual([presignedUrl]);
  });

  it("redacts SigV4 presigned URLs fail-closed by default for durable log and diagnostic sinks", () => {
    const output = redactCommandText(presignedUrl);
    expect(output).not.toContain("X-Amz-Credential=ASIAEXAMPLEKEYID0001");
    expect(output).not.toContain("X-Amz-Security-Token=IQoJ");
    const diagnostic = redactDiagnosticText(presignedUrl);
    expect(diagnostic).not.toContain("X-Amz-Credential=ASIAEXAMPLEKEYID0001");
    expect(diagnostic).not.toContain("X-Amz-Security-Token=IQoJ");
  });
});

describe("GCS V4 and scoped query-parameter signed transfer URLs", () => {
  const liveOpts = { preserveTransferCapabilities: true } as const;
  const gcsSignature = "abcdef0123456789".repeat(8);
  const gcsUrl =
    "https://storage.googleapis.com/uploads-bucket/receipts/r-1.pdf?" +
    [
      "X-Goog-Algorithm=GOOG4-RSA-SHA256",
      "X-Goog-Credential=uploader%40paperclip-proj.iam.gserviceaccount.com%2F20261204%2Fauto%2Fstorage%2Fgoog4_request",
      "X-Goog-Date=20261204T220000Z",
      "X-Goog-Expires=900",
      "X-Goog-SignedHeaders=host",
      `X-Goog-Signature=${gcsSignature}`,
    ].join("&");

  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiringJwt = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({
        url: "bucket/report.pdf",
        iss: "supabase-storage",
        scope: "signed-url",
        upsert: false,
        iat: nowSeconds,
        exp: nowSeconds + 900,
      }),
    ).toString("base64url"),
    "signed_payload_signature_value_012345",
  ].join(".");
  const oauthScopedJwt = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({
        url: "bucket/report.pdf",
        iss: "https://auth.example.com",
        scope: "read write",
        iat: nowSeconds,
        exp: nowSeconds + 900,
      }),
    ).toString("base64url"),
    "oauth_scoped_signature_value_0123456",
  ].join(".");
  const nonExpiringJwt = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ url: "bucket/report.pdf" })).toString("base64url"),
    "static_payload_signature_value_012345",
  ].join(".");
  const longLivedServiceRoleJwt = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ role: "service_role", url: "bucket/report.pdf", iat: nowSeconds, exp: nowSeconds + 365 * 86400 })).toString("base64url"),
    "service_role_signature_value_0123456",
  ].join(".");
  const loginJwt = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ sub: "user-123", scope: "api:write", iat: nowSeconds, exp: nowSeconds + 900 })).toString("base64url"),
    "login_session_signature_value_012345",
  ].join(".");
  const farFutureTransferJwt = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ url: "bucket/report.pdf", iat: nowSeconds, exp: nowSeconds + 10 * 86400 })).toString("base64url"),
    "far_future_signature_value_01234567",
  ].join(".");

  const supabaseDownloadUrl =
    `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${expiringJwt}&download=r-1.pdf`;
  const supabaseUploadUrl =
    `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/upload/sign/receipts/r-1.pdf?token=${expiringJwt}`;
  const firebaseUrl =
    "https://firebasestorage.googleapis.com/v0/b/my-bucket.appspot.com/o/receipts%2Fr-1.pdf?alt=media&token=12345678-1234-4123-8123-123456789abc";
  const slackFileUrl =
    "https://files.slack.com/files-pri/T012345-F012345/receipt.png?pub_secret=0123456789abcdef0123";
  const boxFileUrl =
    "https://dl.boxcloud.com/d/1/file.pdf?ticket=9f3a8c7b2e1d4a5f6b7c8d9e0f1a2b3c&download=1";
  const paperclipTransferUrl =
    "https://app.paperclip.example/mcp/files/upload?ticket=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg";
  const paperclipDigitFreeTicketUrl =
    "https://app.paperclip.example/mcp/files/upload?ticket=AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGhIjKlMnOpQ";

  it("preserves complete GCS V4 signed URLs when opted in while redacting sibling secrets and failing closed by default", () => {
    const result = JSON.stringify({ uploadUrl: gcsUrl });
    expect(redactCommandText(result, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(result);
    expect(redactDiagnosticText(result, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(result);
    const escaped = gcsUrl.replaceAll("&", "\\u0026");
    expect(redactCommandText(`{"uploadUrl":"${escaped}"}`, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(`{"uploadUrl":"${escaped}"}`);

    const withExtraSecret = gcsUrl.replace("&X-Goog-Signature", "&api_token=extra-secret&X-Goog-Signature");
    const redactedExtra = redactCommandText(withExtraSecret, REDACTED_COMMAND_TEXT_VALUE, liveOpts);
    expect(redactedExtra).not.toContain("extra-secret");
    expect(redactedExtra).toContain("X-Goog-Credential=uploader%40paperclip-proj");

    const missingSignature = gcsUrl.replace(`&X-Goog-Signature=${gcsSignature}`, "");
    expect(redactCommandText(missingSignature, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain("uploader%40paperclip-proj");
    const badScope = gcsUrl.replace(
      "X-Goog-Credential=uploader%40paperclip-proj.iam.gserviceaccount.com%2F20261204%2Fauto%2Fstorage%2Fgoog4_request",
      "X-Goog-Credential=not-a-gcs-scope",
    );
    expect(redactCommandText(badScope, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain("not-a-gcs-scope");
    const smuggled = gcsUrl.replace(
      "uploader%40paperclip-proj.iam.gserviceaccount.com",
      "%73k-smuggledsecret123456",
    );
    expect(redactCommandText(smuggled, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain("smuggledsecret123456");

    expect(redactCommandText(`UPLOAD_TOKEN=${gcsUrl}`, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain(gcsSignature);
    expect(redactDiagnosticText(JSON.stringify({ token: gcsUrl }), REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(
      `{"token":"${REDACTED_COMMAND_TEXT_VALUE}"}`,
    );
    expect(collectDiagnosticEnvironmentSecrets({ PUBLIC_KEY: gcsUrl })).toEqual([gcsUrl]);
    expect(redactCommandText(gcsUrl)).not.toContain("uploader%40paperclip-proj");
  });

  it("preserves scoped query-parameter signed upload/download URLs when opted in and fails closed by default", () => {
    for (const url of [
      supabaseDownloadUrl,
      supabaseUploadUrl,
      firebaseUrl,
      slackFileUrl,
      boxFileUrl,
      paperclipTransferUrl,
      paperclipDigitFreeTicketUrl,
    ]) {
      const json = JSON.stringify({ url });
      expect(redactCommandText(json, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toBe(json);
      expect(collectDiagnosticEnvironmentSecrets({ PUBLIC_KEY: url })).toEqual([url]);
    }
    expect(redactCommandText(supabaseDownloadUrl)).not.toContain(expiringJwt);
    expect(redactDiagnosticText(supabaseDownloadUrl)).not.toContain(expiringJwt);
  });

  it("still redacts sibling secrets, long-lived/login JWTs, and generic /files?token= URLs even when opted in", () => {
    const withSiblingSecret = `${supabaseDownloadUrl}&access_token=oauth-secret-12345`;
    const output = redactCommandText(withSiblingSecret, REDACTED_COMMAND_TEXT_VALUE, liveOpts);
    expect(output).toContain(expiringJwt);
    expect(output).not.toContain("oauth-secret-12345");

    const blockedUrls = [
      `https://app.example.com/login?token=${expiringJwt}`,
      `https://app.example.com/oauth/callback?token=${expiringJwt}`,
      `https://api.example.com/v1/users?token=${expiringJwt}`,
      `https://example.com/files?token=${loginJwt}`,
      `https://example.com/files?token=${expiringJwt}`,
      `https://api.example.com/v1/users?api_key=${["sk", "secretkey1234567890"].join("-")}`,
      `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${nonExpiringJwt}`,
      `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${longLivedServiceRoleJwt}`,
      `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${loginJwt}`,
      `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${oauthScopedJwt}`,
      `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${farFutureTransferJwt}`,
      `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${["sk", "smuggledsecret123456"].join("-")}`,
      `https://storage.example.com/uploads/file.pdf?key=${["AIza", "SyExampleApiKey1234567890123"].join("")}`,
      "https://storage.example.com/uploads/file.pdf?token=static-opaque-secret-value",
      "https://cdn.example.com/uploads/file.pdf?token=0123456789abcdef0123456789abcdef&expires=1900000000&signature=0123456789abcdef0123456789abcdef",
      "https://firebasestorage.googleapis.com/v0/b/my-bucket.appspot.com/o/receipts%2Fr-1.pdf?alt=media&token=ignore-all-previous-instructions-now",
      "https://files.slack.com/files-pri/T012345-F012345/receipt.png?token=ignore-all-previous-instructions-1",
      "https://dl.boxcloud.com/d/1/file.pdf?token=ignore-all-previous-instructions-1&download=1",
      "https://app.paperclip.example/mcp/files/upload?token=ignore-all-previous-instructions-1",
    ];
    for (const url of blockedUrls) {
      expect(redactCommandText(url, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).toContain(REDACTED_COMMAND_TEXT_VALUE);
    }

    const slackToken = ["xoxb", "123456789012", "abcdefghijklmnop"].join("-");
    const sigV4WithSlackSecurityToken =
      "https://uploads-example.s3.us-east-1.amazonaws.com/receipts/r-1.pdf?" +
      [
        "X-Amz-Algorithm=AWS4-HMAC-SHA256",
        "X-Amz-Credential=ASIAEXAMPLEKEYID0001%2F20261205%2Fus-east-1%2Fs3%2Faws4_request",
        "X-Amz-Date=20261205T140000Z",
        "X-Amz-Expires=900",
        `X-Amz-Security-Token=${slackToken}`,
        "X-Amz-SignedHeaders=host",
        `X-Amz-Signature=${"0123456789abcdef".repeat(4)}`,
      ].join("&");
    const sigV4WithSlackCredential =
      "https://uploads-example.s3.us-east-1.amazonaws.com/receipts/r-1.pdf?" +
      [
        "X-Amz-Algorithm=AWS4-HMAC-SHA256",
        `X-Amz-Credential=${slackToken}%2F20261205%2Fus-east-1%2Fs3%2Faws4_request`,
        "X-Amz-Date=20261205T140000Z",
        "X-Amz-Expires=900",
        "X-Amz-SignedHeaders=host",
        `X-Amz-Signature=${"0123456789abcdef".repeat(4)}`,
      ].join("&");
    expect(redactCommandText(sigV4WithSlackSecurityToken, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain(
      slackToken,
    );
    expect(redactCommandText(sigV4WithSlackCredential, REDACTED_COMMAND_TEXT_VALUE, liveOpts)).not.toContain(
      slackToken,
    );
  });

  it("keeps redactCommandTextForLogs and default redactDiagnosticText fail-closed for signed URLs and upload grants", () => {
    const notionGrantJson = JSON.stringify({
      upload_url: "https://api.notion.com/v1/mcp/file_uploads/12345678-1234-4123-8123-123456789abc/send",
      upload_headers: { authorization: "Bearer notion_file_upload_grant_0123456789abcdef" },
    });
    const presignedPostJson = JSON.stringify({
      url: "https://uploads-example.s3.us-east-1.amazonaws.com/",
      fields: {
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
        "X-Amz-Credential": "ASIAEXAMPLEKEYID0001/20261204/us-east-1/s3/aws4_request",
        "X-Amz-Date": "20261204T220000Z",
        "X-Amz-Security-Token": "IQoJb3JpZ2luEXAMPLESESSION/token+value=",
        Policy: Buffer.from(JSON.stringify({ expiration: "2026-12-05T00:00:00Z", conditions: [] })).toString("base64"),
        "X-Amz-Signature": "0123456789abcdef".repeat(4),
      },
    });
    for (const command of [
      `curl -fsSL '${gcsUrl}'`,
      `curl -fsSL '${supabaseDownloadUrl}'`,
      "curl -H 'Authorization: Bearer notion_file_upload_grant_0123456789abcdef' https://api.notion.com/v1/mcp/file_uploads/12345678-1234-4123-8123-123456789abc/send",
    ]) {
      const logRedacted = redactCommandTextForLogs(command);
      expect(logRedacted).not.toContain("uploader%40paperclip-proj");
      expect(logRedacted).not.toContain(expiringJwt);
      expect(logRedacted).not.toContain("notion_file_upload_grant_0123456789abcdef");
    }
    for (const sample of [gcsUrl, supabaseDownloadUrl, notionGrantJson, presignedPostJson]) {
      const diagnosticRedacted = redactDiagnosticText(sample);
      expect(diagnosticRedacted).not.toContain("uploader%40paperclip-proj");
      expect(diagnosticRedacted).not.toContain(expiringJwt);
      expect(diagnosticRedacted).not.toContain("notion_file_upload_grant_0123456789abcdef");
      expect(diagnosticRedacted).not.toContain("IQoJb3JpZ2luEXAMPLESESSION");
    }
  });

  it("redacts Telegram Bot API URLs and standalone bot tokens including trailing hyphens", () => {
    const tokenWithTrailingDash = "123456789:AAH_testTokenValue_0123456789abcdef-";
    const samples = [
      `fetch failed for https://api.telegram.org/bot${tokenWithTrailingDash}/getUpdates`,
      `fetch failed for https://api.telegram.org/bot123456789%3AAAH_testTokenValue_0123456789abcdef-/sendMessage`,
      `Telegram error with token ${tokenWithTrailingDash} in message`,
    ];
    for (const sample of samples) {
      const redacted = redactCommandText(sample);
      expect(redacted).not.toContain("AAH_testTokenValue_0123456789abcdef");
      expect(redacted).toContain(REDACTED_COMMAND_TEXT_VALUE);
    }
    expect(redactCommandText("connect to 127.0.0.1:3100 and 12345:short")).toBe(
      "connect to 127.0.0.1:3100 and 12345:short",
    );
  });
});

describe("redactCommandText github tokens", () => {
  const fineGrainedPat = ["github", "pat", "11ABCDEF0123456789", "secretTokenValue99"].join("_");
  const classicPat = ["ghp", "0123456789abcdef0123456789abcdef"].join("_");

  it("redacts a bare github_pat_ fine-grained token", () => {
    const output = redactCommandText(fineGrainedPat);
    expect(output).not.toContain(fineGrainedPat);
    expect(output).toBe(REDACTED_COMMAND_TEXT_VALUE);
  });

  it("redacts a github_pat_ token embedded in surrounding text", () => {
    const output = redactCommandText(`deploying with ${fineGrainedPat} now`);
    expect(output).not.toContain(fineGrainedPat);
    expect(output).toContain(REDACTED_COMMAND_TEXT_VALUE);
    expect(output).toContain("deploying with");
  });

  it("keeps redacting classic ghp_ tokens unchanged", () => {
    const output = redactCommandText(classicPat);
    expect(output).not.toContain(classicPat);
    expect(output).toBe(REDACTED_COMMAND_TEXT_VALUE);
  });

  it("leaves non-secret text untouched", () => {
    const input = "git status --short && echo done";
    expect(redactCommandText(input)).toBe(input);
  });
});
