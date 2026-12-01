import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  bankAccounts,
  bankConnections,
  bankTransactions,
  companies,
  companySecrets,
  createDb,
  creditScores,
  externalInboxSources,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";
import { errorHandler } from "../middleware/error-handler.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { createHttpLogger } from "../middleware/logger.js";
import { financeRoutes } from "../routes/finance.js";
import { infisicalProvider } from "../secrets/infisical-provider.js";
import { agentMayReadFinance, assertFinanceSwitchChange } from "../services/finance-access.js";
import {
  CREDIT_EMAIL_PARSERS,
  creditKarmaParser,
  creditWiseParser,
  experianParser,
  fetchCreditScoreEmails,
  parseScoreText,
} from "../services/finance-sources/credit-email.js";
import { fetchMercury, mapMercuryAccount, mapMercuryTransaction } from "../services/finance-sources/mercury.js";
import { financeService } from "../services/finance-sources/service.js";
import { claimSetupToken, decodeSetupToken, fetchSimplefin } from "../services/finance-sources/simplefin.js";
import { cleanAccountName, maskFrom } from "../services/finance-sources/types.js";
import type { GogRunner } from "../services/external-inbox/gog.js";

/*
 * Every provider call here goes to a mocked fetch with invented data. Nothing
 * reaches SimpleFIN, Mercury or Gmail.
 */

const CLAIM_URL = "https://beta-bridge.simplefin.org/simplefin/claim/INVENTED-CLAIM-0001";
const SETUP_TOKEN = Buffer.from(CLAIM_URL).toString("base64");
const ACCESS_USER = "invented-user";
const ACCESS_PASS = "invented-pass-canary";
const ACCESS_URL = `https://${ACCESS_USER}:${ACCESS_PASS}@beta-bridge.simplefin.org/simplefin`;
const MERCURY_TOKEN = "secret-token:mercury_invented_readonly_canary";
const INFISICAL_ENV_NAMES = [
  "INFISICAL_SITE_URL", "INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET", "INFISICAL_PROJECT_ID", "INFISICAL_ENVIRONMENT",
] as const;

const DAY = 86_400;
const T0 = Date.UTC(2026, 10, 20) / 1000; // 2026-11-20

function simplefinBody(extra: { pendingPosted?: boolean } = {}) {
  return {
    errors: ["Chase: You must re-authenticate this connection at SimpleFIN Bridge."],
    accounts: [
      {
        id: "ACT-invented-boa-1",
        name: "Advantage Checking 000012345678",
        currency: "USD",
        balance: "2500.10",
        "available-balance": "2400.00",
        "balance-date": T0 + 2 * DAY,
        org: { name: "Bank of America", domain: "bankofamerica.com" },
        transactions: [
          { id: "TRN-1", posted: T0, amount: "-42.50", description: "INVENTED COFFEE ROASTERS", payee: "Invented Coffee" },
          { id: "TRN-2", posted: T0 + DAY, amount: "1500.00", description: "PAYROLL INVENTED INC" },
          extra.pendingPosted
            ? { id: "TRN-3", posted: T0 + 2 * DAY, amount: "-12.00", description: "INVENTED PARKING", pending: false }
            : { id: "TRN-3", posted: 0, transacted_at: T0 + 2 * DAY, amount: "-12.00", description: "INVENTED PARKING", pending: true },
        ],
      },
      {
        id: "ACT-invented-fid-1",
        name: "Brokerage (…9876)",
        currency: "USD",
        balance: "10000",
        "balance-date": T0 + 2 * DAY,
        org: { name: "Fidelity" },
        transactions: [],
      },
    ],
  };
}

type FetchCall = { url: string; method: string; headers: Record<string, string> };

function mockFetch(handler: (url: URL, init: RequestInit) => Response) {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({ url: input, method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string> });
    return handler(url, init);
  });
  return { fn, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function simplefinFetch(body: () => unknown = () => simplefinBody()) {
  return mockFetch((url, init) => {
    if (url.pathname.includes("/claim/")) {
      expect(init.method).toBe("POST");
      return new Response(ACCESS_URL, { status: 200 });
    }
    if (url.pathname.endsWith("/accounts")) return json(body());
    return new Response("not found", { status: 404 });
  });
}

const mercuryAccounts = {
  accounts: [{
    id: "merc-acct-invented-1",
    name: "Mercury Checking ••4321",
    nickname: "Veto Operating",
    accountNumber: "202200004321",
    kind: "checking",
    currentBalance: 50123.45,
    availableBalance: 50000,
  }],
};
const mercuryTransactions = {
  transactions: [
    { id: "merc-txn-1", amount: -120.5, bankDescription: "INVENTED SAAS", counterpartyName: "Invented SaaS Co", postedAt: "2026-11-21T10:00:00Z", status: "sent" },
    { id: "merc-txn-2", amount: 9000, bankDescription: "INVENTED ESCROW PAYOUT", counterpartyName: "Invented Escrow", postedAt: "2026-11-22T10:00:00Z", status: "sent", note: "Q4" },
    { id: "merc-txn-3", amount: -5, bankDescription: "FAILED", status: "failed" },
  ],
};

function mercuryFetch() {
  return mockFetch(url => {
    if (url.pathname === "/api/v1/accounts") return json(mercuryAccounts);
    if (/^\/api\/v1\/account\/[^/]+\/transactions$/.test(url.pathname)) return json(mercuryTransactions);
    return new Response("not found", { status: 404 });
  });
}

describe("SimpleFIN client", () => {
  it("decodes a Setup Token only to an https simplefin.org claim URL", () => {
    expect(decodeSetupToken(` ${SETUP_TOKEN}\n`).toString()).toBe(CLAIM_URL);
    expect(() => decodeSetupToken(Buffer.from("https://evil.example.com/claim/x").toString("base64"))).toThrow(/isn't from SimpleFIN/);
    expect(() => decodeSetupToken(Buffer.from("http://beta-bridge.simplefin.org/claim/x").toString("base64"))).toThrow(/isn't from SimpleFIN/);
    expect(() => decodeSetupToken("not a token!")).toThrow(/doesn't look like/);
  });

  it("claims once with a POST and returns the Access URL", async () => {
    const { fn, calls } = simplefinFetch();
    expect(await claimSetupToken(SETUP_TOKEN, fn)).toBe(ACCESS_URL);
    expect(calls).toEqual([expect.objectContaining({ url: CLAIM_URL, method: "POST" })]);
  });

  it("explains a used token without echoing it", async () => {
    const { fn } = mockFetch(() => new Response("Forbidden", { status: 403 }));
    const error = await claimSetupToken(SETUP_TOKEN, fn).catch(e => e as Error);
    expect(error.message).toMatch(/already be used/);
    expect(error.message).not.toContain(SETUP_TOKEN);
  });

  it("reads accounts with basic auth taken out of the URL, masks numbers and ties errors to an institution", async () => {
    const { fn, calls } = simplefinFetch();
    const result = await fetchSimplefin(ACCESS_URL, { since: new Date(T0 * 1000), fetchImpl: fn });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).not.toContain(ACCESS_PASS);
    expect(calls[0]!.url).toBe(`https://beta-bridge.simplefin.org/simplefin/accounts?start-date=${T0}&pending=1`);
    expect(calls[0]!.headers.authorization).toBe(`Basic ${Buffer.from(`${ACCESS_USER}:${ACCESS_PASS}`).toString("base64")}`);

    const [boa, fid] = result.accounts;
    expect(boa).toMatchObject({
      name: "Advantage Checking …5678", institution: "Bank of America", mask: "5678",
      balance: "2500.10", availableBalance: "2400.00",
    });
    expect(JSON.stringify(result)).not.toContain("000012345678");
    expect(boa!.transactions.map(t => [t.providerTransactionId, t.amount, t.pending])).toEqual([
      ["TRN-1", "-42.50", false], ["TRN-2", "1500.00", false], ["TRN-3", "-12.00", true],
    ]);
    expect(boa!.transactions[2]!.postedAt?.getTime()).toBe((T0 + 2 * DAY) * 1000);
    expect(fid).toMatchObject({ institution: "Fidelity", mask: "9876", balance: "10000" });
    expect(result.institutionErrors).toEqual([
      { institution: "Chase", message: "Chase: You must re-authenticate this connection at SimpleFIN Bridge." },
    ]);
  });

  it("sends an end date when given one and drops SimpleFIN's 90-day cap notice", async () => {
    const { fn, calls } = simplefinFetch(() => {
      const body = simplefinBody();
      return { ...body, errors: ["Requested date range exceeds limit of 90 days and was capped.", ...body.errors] };
    });
    const result = await fetchSimplefin(ACCESS_URL, {
      since: new Date(T0 * 1000), until: new Date((T0 + 89 * DAY) * 1000), fetchImpl: fn,
    });
    expect(calls[0]!.url).toBe(`https://beta-bridge.simplefin.org/simplefin/accounts?start-date=${T0}&end-date=${T0 + 89 * DAY}&pending=1`);
    expect(result.institutionErrors).toEqual([
      { institution: "Chase", message: "Chase: You must re-authenticate this connection at SimpleFIN Bridge." },
    ]);
  });

  it("says when SimpleFIN no longer accepts the connection", async () => {
    const { fn } = mockFetch(() => new Response("", { status: 403 }));
    const error = await fetchSimplefin(ACCESS_URL, { since: new Date(), fetchImpl: fn }).catch(e => e as Error);
    expect(error.message).toMatch(/new Setup Token/);
    expect(error.message).not.toContain(ACCESS_PASS);
  });
});

describe("Mercury client", () => {
  it("uses only GET with a Bearer token and keeps the last 4 of the account number", async () => {
    const { fn, calls } = mercuryFetch();
    const result = await fetchMercury(MERCURY_TOKEN, { since: new Date("2026-11-01T00:00:00Z"), fetchImpl: fn });
    expect(calls.every(c => c.method === "GET")).toBe(true);
    expect(calls.every(c => c.headers.authorization === `Bearer ${MERCURY_TOKEN}`)).toBe(true);
    expect(calls.map(c => new URL(c.url).pathname)).toEqual(["/api/v1/accounts", "/api/v1/account/merc-acct-invented-1/transactions"]);
    expect(new URL(calls[1]!.url).searchParams.get("start")).toBe("2026-11-01");
    expect(result.accounts[0]).toMatchObject({ name: "Veto Operating", institution: "Mercury", mask: "4321", balance: "50123.45", type: "checking" });
    expect(JSON.stringify(result)).not.toContain("202200004321");
    // A failed transaction never moved money.
    expect(result.accounts[0]!.transactions.map(t => t.providerTransactionId)).toEqual(["merc-txn-1", "merc-txn-2"]);
  });

  it("maps a pending transaction and joins memo and note", () => {
    expect(mapMercuryTransaction({ id: "x", amount: "-3.10", status: "pending", externalMemo: "inv 7", note: "ok" }))
      .toMatchObject({ pending: true, amount: "-3.10", memo: "inv 7 · ok" });
    expect(mapMercuryAccount({ id: "a", accountNumber: "9" })).toMatchObject({ mask: null, name: "Mercury account" });
  });

  it("explains a refused token", async () => {
    const { fn } = mockFetch(() => new Response("", { status: 401 }));
    await expect(fetchMercury(MERCURY_TOKEN, { since: new Date(), fetchImpl: fn })).rejects.toThrow(/read-only token/);
  });

  it("keeps only the last 4 digits", () => {
    expect(maskFrom("1234567890")).toBe("7890");
    expect(maskFrom("Card")).toBeNull();
    expect(cleanAccountName("Savings 123456789")).toBe("Savings …6789");
  });
});

describe("CreditWise parser", () => {
  const email = (subject: string, text: string, from = "Capital One <creditwise@notification.capitalone.com>") =>
    ({ id: "m", from, subject, text, date: null });

  it("reads bureau, score and change", () => {
    const parsed = creditWiseParser.parse(email("Your TransUnion credit score went up",
      "Good news! Your TransUnion VantageScore 3.0 credit score went up 12 points to 742."));
    expect(parsed).toEqual({ bureau: "TransUnion", score: 742, change: 12 });
    expect(parseScoreText("Your Experian score dropped 7 points to 701.")).toEqual({ bureau: "Experian", score: 701, change: -7 });
    expect(parseScoreText("Your credit score is now 688")).toEqual({ bureau: null, score: 688, change: null });
  });

  it("records a change with no number as score null", () => {
    expect(creditWiseParser.parse(email("Your Experian credit score has changed", "Sign in to CreditWise to see what changed.")))
      .toEqual({ bureau: "Experian", score: null, change: null });
  });

  it("ignores Capital One mail that isn't a score alert", () => {
    const statement = email("Your statement is ready", "Your Quicksilver statement is ready to view.");
    expect(creditWiseParser.matches(statement)).toBe(false);
    expect(creditWiseParser.matches(email("Your credit score changed", "x", "Someone <promo@example.com>"))).toBe(false);
    expect(creditWiseParser.parse(email("CreditWise tips", "Learn how credit works with CreditWise."))).toBeNull();
  });

  it("searches messages read-only and keeps one entry per message", async () => {
    const calls: Array<readonly string[]> = [];
    const run: GogRunner = async args => {
      calls.push(args);
      return JSON.stringify({ messages: [
        { id: "msg-1", threadId: "t-1", from: "CreditWise <creditwise@notification.capitalone.com>", subject: "Your TransUnion credit score went up",
          date: "2026-11-25T14:00:00Z", body: "Your TransUnion credit score went up 4 points to 731." },
        { id: "msg-2", threadId: "t-1", from: "CreditWise <creditwise@notification.capitalone.com>", subject: "Your TransUnion credit score went up",
          date: "2026-11-18T14:00:00Z", snippet: "Your TransUnion credit score went up 3 points to 727." },
        { id: "msg-3", from: "Capital One <capitalone@notification.capitalone.com>", subject: "Payment received", body: "Thanks for your payment." },
      ] });
    };
    const found = await fetchCreditScoreEmails("seb@example.com", { run });
    // One search per sender: CreditWise, Credit Karma, Experian.
    expect(calls).toHaveLength(3);
    expect(calls.every(c => c.slice(0, 3).join(" ") === "gmail messages search" && c.includes("--readonly"))).toBe(true);
    expect(calls.map(c => c[3])).toEqual([
      expect.stringContaining("from:capitalone.com"),
      expect.stringContaining("from:creditkarma.com"),
      expect.stringContaining("from:experian.com"),
    ]);
    expect(calls.flat().some(a => /send|reply|archive|trash|modify|mark/.test(a))).toBe(false);
    expect(found.map(f => [f.externalId, f.bureau, f.score, f.change, f.reportedAt.toISOString()])).toEqual([
      ["msg-1", "TransUnion", 731, 4, "2026-11-25T14:00:00.000Z"],
      ["msg-2", "TransUnion", 727, 3, "2026-11-18T14:00:00.000Z"],
    ]);
  });
});

describe("Credit Karma and Experian parsers", () => {
  const email = (from: string, subject: string, text: string) => ({ id: "m", from, subject, text, date: null });

  it("reads Credit Karma's TransUnion and Equifax alerts and skips its offers", () => {
    const karma = "Credit Karma <notifications@creditkarma.com>";
    const alert = email(karma, "Your Equifax score went up", "Nice work! Your Equifax credit score went up 9 points to 712.");
    expect(creditKarmaParser.matches(alert)).toBe(true);
    expect(creditKarmaParser.parse(alert)).toEqual({ bureau: "Equifax", score: 712, change: 9 });
    expect(creditKarmaParser.matches(email(karma, "New card offers for you", "See cards picked for you."))).toBe(false);
    expect(creditKarmaParser.matches(email("Promo <x@example.com>", "Your score went up", "to 700"))).toBe(false);
  });

  it("reads Experian's FICO alerts as Experian when the bureau isn't named", () => {
    const experian = "Experian <alerts@experian.com>";
    const alert = email(experian, "Your FICO® Score changed", "Your FICO® Score decreased 4 points to 765.");
    expect(experianParser.matches(alert)).toBe(true);
    expect(experianParser.parse(alert)).toEqual({ bureau: "Experian", score: 765, change: -4 });
    expect(experianParser.parse(email(experian, "Your monthly score summary", "Your score is 770"))).toEqual({ bureau: "Experian", score: 770, change: null });
  });

  it("are all searched, after CreditWise", () => {
    expect(CREDIT_EMAIL_PARSERS.map(p => p.id)).toEqual(["creditwise", "creditkarma", "experian"]);
  });
});

describe("Finance switch", () => {
  it("is off unless explicitly true, and only the board can change it", () => {
    expect(agentMayReadFinance(undefined)).toBe(false);
    expect(agentMayReadFinance({ canReadFinance: "true" })).toBe(false);
    expect(agentMayReadFinance({ canReadFinance: true })).toBe(true);
    expect(() => assertFinanceSwitchChange({}, { canReadFinance: true }, true)).toThrow(/Only the board/);
    expect(() => assertFinanceSwitchChange(null, { canReadFinance: true }, true)).toThrow(/Only the board/);
    expect(() => assertFinanceSwitchChange({ canReadFinance: true }, { canReadFinance: true }, true)).not.toThrow();
    expect(() => assertFinanceSwitchChange({}, { canReadFinance: true }, false)).not.toThrow();
  });
});

describe("Finance routes are read-only", () => {
  it("has no route that could pay, transfer or change anything at an institution", () => {
    const router = financeRoutes({} as never) as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> };
    const routes = router.stack.filter(layer => layer.route).map(layer => ({
      path: layer.route!.path,
      methods: Object.keys(layer.route!.methods).sort(),
    }));
    expect(routes).toEqual([
      { path: "/companies/:companyId/finance/connections", methods: ["get"] },
      { path: "/companies/:companyId/finance/simplefin", methods: ["put"] },
      { path: "/companies/:companyId/finance/mercury", methods: ["put"] },
      { path: "/companies/:companyId/finance/mercury/infisical", methods: ["get"] },
      { path: "/companies/:companyId/finance/mercury/infisical", methods: ["put"] },
      { path: "/companies/:companyId/finance/:provider", methods: ["delete"] },
      { path: "/companies/:companyId/finance/sync", methods: ["post"] },
      { path: "/companies/:companyId/finance/accounts", methods: ["get"] },
      { path: "/companies/:companyId/finance/transactions", methods: ["get"] },
      { path: "/companies/:companyId/finance/credit-scores", methods: ["get"] },
    ]);
    expect(routes.some(r => /pay|transfer|send|move|wire|ach/i.test(r.path))).toBe(false);
  });
});

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("Finance service and routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let isolatedHome: ReturnType<typeof createIsolatedTestHome>;
  let clock = new Date("2026-11-25T12:00:00Z");

  beforeAll(async () => {
    isolatedHome = createIsolatedTestHome();
    vi.stubEnv("PAPERCLIP_HOME", isolatedHome.home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "finance-fixture");
    vi.stubEnv("PAPERCLIP_SECRETS_PROVIDER", "local_encrypted");
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "b".repeat(64));
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-finance-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    if (externalUrl) await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  }, 30_000);

  afterEach(async () => {
    clock = new Date("2026-11-25T12:00:00Z");
    await db.delete(creditScores);
    await db.delete(bankTransactions);
    await db.delete(bankAccounts);
    await db.delete(bankConnections);
    await db.delete(externalInboxSources);
    await db.delete(agents);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
    vi.unstubAllEnvs();
    isolatedHome?.cleanup();
  });

  async function company() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Veto", issuePrefix: randomUUID().slice(0, 6).toUpperCase() });
    return companyId;
  }

  function buildAppAs(actor: Record<string, unknown>, fetchImpl: ReturnType<typeof mockFetch>["fn"], logs?: string[]) {
    const app = express();
    app.use(express.json());
    if (logs) {
      const stream = new Writable({ write(chunk, _encoding, callback) { logs.push(chunk.toString()); callback(); } });
      app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    }
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = actor;
      next();
    });
    app.use("/api", financeRoutes(db, { fetchImpl, now: () => clock }));
    app.use(errorHandler);
    return app;
  }

  const board = (companyId: string) => ({
    type: "board", userId: "board-owner", companyIds: [companyId], source: "local_implicit", isInstanceAdmin: true,
  });

  it("claims SimpleFIN, keeps the Access URL only as a server-only secret, and stores accounts and transactions once", async () => {
    const companyId = await company();
    const { fn } = simplefinFetch();
    const logs: string[] = [];
    const app = buildAppAs(board(companyId), fn, logs);

    const connect = await request(app).put(`/api/companies/${companyId}/finance/simplefin`).send({ setupToken: SETUP_TOKEN });
    expect(connect.status).toBe(200);
    expect(connect.body.connection).toMatchObject({
      provider: "simplefin", connected: true, lastError: null, accountCount: 2,
      institutionErrors: [{ institution: "Chase", message: expect.stringMatching(/re-authenticate/) }],
    });

    // The credential is a system secret, not a column, and never comes back.
    const [row] = await db.select().from(bankConnections).where(eq(bankConnections.companyId, companyId));
    expect(row!.credentialSecretId).toBeTruthy();
    const [secret] = await db.select().from(companySecrets).where(eq(companySecrets.id, row!.credentialSecretId!));
    expect(secret).toMatchObject({ systemPurpose: "finance_credential", provider: "local_encrypted" });
    expect(JSON.stringify(secret)).not.toContain(ACCESS_PASS);
    const status = await request(app).get(`/api/companies/${companyId}/finance/connections`);
    expect(JSON.stringify(status.body)).not.toContain(ACCESS_PASS);
    expect(JSON.stringify(status.body)).not.toContain("simplefin.org");
    expect(JSON.stringify(connect.body)).not.toContain(ACCESS_PASS);

    const accounts = await request(app).get(`/api/companies/${companyId}/finance/accounts`);
    expect(accounts.body.readOnly).toBe(true);
    expect(accounts.body.accounts.map((a: { name: string; mask: string; balance: string }) => [a.name, a.mask, a.balance])).toEqual([
      ["Advantage Checking …5678", "5678", "2500.10"],
      ["Brokerage (…9876)", "9876", "10000.00"],
    ]);

    // A second sync after the pending transaction posts updates it in place.
    clock = new Date("2026-11-25T18:30:00Z");
    const svc = financeService(db, { fetchImpl: simplefinFetch(() => simplefinBody({ pendingPosted: true })).fn, now: () => clock });
    const [saved] = await db.select().from(bankConnections).where(eq(bankConnections.companyId, companyId));
    await svc.syncConnection(saved!);
    const txns = await request(app).get(`/api/companies/${companyId}/finance/transactions`);
    expect(txns.body.transactions.map((t: { description: string; amount: string; pending: boolean }) => [t.description, t.amount, t.pending])).toEqual([
      ["INVENTED PARKING", "-12.00", false],
      ["PAYROLL INVENTED INC", "1500.00", false],
      ["INVENTED COFFEE ROASTERS", "-42.50", false],
    ]);

    const filtered = await request(app).get(`/api/companies/${companyId}/finance/transactions`)
      .query({ q: "coffee", since: "2026-11-19T00:00:00Z", before: "2026-11-21T00:00:00Z", limit: 5 });
    expect(filtered.body.transactions.map((t: { payee: string }) => t.payee)).toEqual(["Invented Coffee"]);
    const byAccount = await request(app).get(`/api/companies/${companyId}/finance/transactions`)
      .query({ account: accounts.body.accounts[1].id });
    expect(byAccount.body.transactions).toEqual([]);
    expect((await request(app).get(`/api/companies/${companyId}/finance/transactions`).query({ q: "%" })).body.transactions).toEqual([]);
    expect((await request(app).get(`/api/companies/${companyId}/finance/transactions`).query({ limit: 9999 })).status).toBe(400);

    expect(logs.join("")).not.toContain(SETUP_TOKEN);
    expect(logs.join("")).not.toContain(ACCESS_PASS);
  });

  it("reads SimpleFIN in 89-day windows and backfills older history once, without touching balances", async () => {
    const companyId = await company();
    const nowSec = clock.getTime() / 1000;
    const windows: Array<[number, number | null]> = [];
    const { fn } = mockFetch(url => {
      if (url.pathname.includes("/claim/")) return new Response(ACCESS_URL, { status: 200 });
      const start = Number(url.searchParams.get("start-date"));
      const end = url.searchParams.has("end-date") ? Number(url.searchParams.get("end-date")) : null;
      windows.push([start, end]);
      const body = simplefinBody();
      if (end === null) return json(body);
      // The first older window has one old charge; the one after it is empty, so the walk stops.
      body.accounts[0]!.balance = "1.00";
      body.accounts[0]!.transactions = (windows.length === 2
        ? [{ id: "TRN-OLD", posted: end - 30 * DAY, amount: "-9.99", description: "INVENTED OLD CHARGE" }]
        : []) as never;
      return json({ ...body, errors: [] });
    });
    const app = buildAppAs(board(companyId), fn);
    expect((await request(app).put(`/api/companies/${companyId}/finance/simplefin`).send({ setupToken: SETUP_TOKEN })).status).toBe(200);

    expect(windows).toEqual([
      [nowSec - 89 * DAY, null],
      [nowSec - 178 * DAY, nowSec - 89 * DAY],
      [nowSec - 267 * DAY, nowSec - 178 * DAY],
    ]);
    const txns = await db.select().from(bankTransactions);
    expect(txns.map(t => t.providerTransactionId).sort()).toEqual(["TRN-1", "TRN-2", "TRN-3", "TRN-OLD"]);
    const accounts = await request(app).get(`/api/companies/${companyId}/finance/accounts`);
    expect(accounts.body.accounts[0].balance).toBe("2500.10");

    // Older history is stored now, so a later sync, even from a fresh service, makes one request.
    clock = new Date(clock.getTime() + 6 * 3_600_000);
    const [row] = await db.select().from(bankConnections).where(eq(bankConnections.companyId, companyId));
    await financeService(db, { fetchImpl: fn, now: () => clock }).syncConnection(row!);
    expect(windows).toHaveLength(4);
    expect(windows[3]![1]).toBeNull();
  });

  it("connects Mercury, refuses Sync now inside the cooldown, and forgets everything on disconnect", async () => {
    const companyId = await company();
    const { fn, calls } = mercuryFetch();
    const logs: string[] = [];
    const app = buildAppAs(board(companyId), fn, logs);

    const connect = await request(app).put(`/api/companies/${companyId}/finance/mercury`).send({ apiKey: MERCURY_TOKEN });
    expect(connect.status).toBe(200);
    expect(connect.body.connection).toMatchObject({ provider: "mercury", connected: true, accountCount: 1 });
    expect(calls.every(c => c.method === "GET")).toBe(true);

    const again = await request(app).post(`/api/companies/${companyId}/finance/sync`).send({ provider: "mercury" });
    expect(again.status).toBe(409);
    clock = new Date(clock.getTime() + 11 * 60_000);
    const synced = await request(app).post(`/api/companies/${companyId}/finance/sync`).send({ provider: "mercury" });
    expect(synced.status).toBe(200);
    expect((await db.select().from(bankTransactions)).length).toBe(2);

    const [row] = await db.select().from(bankConnections).where(eq(bankConnections.companyId, companyId));
    const removed = await request(app).delete(`/api/companies/${companyId}/finance/mercury`);
    expect(removed.status).toBe(200);
    expect(removed.body.connections.find((c: { provider: string }) => c.provider === "mercury")).toMatchObject({ connected: false });
    expect(await db.select().from(bankAccounts)).toEqual([]);
    const [secret] = await db.select().from(companySecrets).where(eq(companySecrets.id, row!.credentialSecretId!));
    expect(secret?.status ?? "deleted").toBe("deleted");
    expect(logs.join("")).not.toContain(MERCURY_TOKEN);
  });

  it("keeps a Work and a Personal Mercury token side by side, each with its own accounts", async () => {
    const companyId = await company();
    const { fn, calls } = mercuryFetch();
    const logs: string[] = [];
    const app = buildAppAs(board(companyId), fn, logs);

    const work = await request(app).put(`/api/companies/${companyId}/finance/mercury`).send({ apiKey: MERCURY_TOKEN });
    expect(work.body.connection).toMatchObject({ provider: "mercury", connected: true, accountCount: 1 });
    const personal = await request(app).put(`/api/companies/${companyId}/finance/mercury`)
      .send({ apiKey: `${MERCURY_TOKEN}_personal`, which: "personal" });
    expect(personal.status).toBe(200);
    expect(personal.body.connection).toMatchObject({ provider: "mercury_personal", connected: true, accountCount: 1 });
    expect(calls.every(c => c.method === "GET")).toBe(true);

    const accounts = await request(app).get(`/api/companies/${companyId}/finance/accounts`);
    expect(accounts.body.accounts.map((a: { provider: string }) => a.provider).sort()).toEqual(["mercury", "mercury_personal"]);

    const bad = await request(app).put(`/api/companies/${companyId}/finance/mercury`).send({ apiKey: MERCURY_TOKEN, which: "family" });
    expect(bad.status).toBe(400);

    const removed = await request(app).delete(`/api/companies/${companyId}/finance/mercury_personal`);
    expect(removed.status).toBe(200);
    const left = removed.body.connections as Array<{ provider: string; connected: boolean }>;
    expect(left.find(c => c.provider === "mercury")).toMatchObject({ connected: true });
    expect(left.find(c => c.provider === "mercury_personal")).toMatchObject({ connected: false });
    expect((await db.select().from(bankAccounts)).length).toBe(1);
    expect(logs.join("")).not.toContain(MERCURY_TOKEN);
  });

  it("shows the Infisical setup steps when INFISICAL_* is missing", async () => {
    const companyId = await company();
    for (const name of INFISICAL_ENV_NAMES) vi.stubEnv(name, "");
    const app = buildAppAs(board(companyId), mercuryFetch().fn);
    const options = await request(app).get(`/api/companies/${companyId}/finance/mercury/infisical`);
    expect(options.status).toBe(200);
    expect(options.body).toMatchObject({ configured: false, secrets: [] });
    expect(options.body.setupSteps.join(" ")).toMatch(/INFISICAL_CLIENT_ID/);
    const link = await request(app).put(`/api/companies/${companyId}/finance/mercury/infisical`)
      .send({ externalRef: "infisical://proj-invented/prod/finance/MERCURY_API_TOKEN" });
    expect(link.status).toBe(422);
    expect(await db.select().from(companySecrets)).toEqual([]);
  });

  it("links Mercury to a token in Infisical, storing only the reference", async () => {
    const companyId = await company();
    vi.stubEnv("INFISICAL_SITE_URL", "https://infisical.invented.test");
    vi.stubEnv("INFISICAL_CLIENT_ID", "invented-client");
    vi.stubEnv("INFISICAL_CLIENT_SECRET", "invented-client-secret");
    vi.stubEnv("INFISICAL_PROJECT_ID", "proj-invented");
    vi.stubEnv("INFISICAL_ENVIRONMENT", "prod");
    infisicalProvider.clearCache();
    const infisicalCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      infisicalCalls.push(`${url.pathname}?${url.searchParams.toString()}`);
      if (url.pathname === "/api/v1/auth/universal-auth/login") return json({ accessToken: "invented-access", expiresIn: 600 });
      if (url.pathname === "/api/v3/secrets/raw") {
        return json({ secrets: [
          { secretKey: "MERCURY_API_TOKEN", secretPath: "/finance", secretValue: "should-never-be-copied" },
          { secretKey: "OTHER_KEY", secretPath: "/" },
        ] });
      }
      if (url.pathname === "/api/v3/secrets/raw/MERCURY_API_TOKEN") return json({ secret: { secretValue: MERCURY_TOKEN } });
      return new Response("not found", { status: 404 });
    }));
    try {
      const { fn, calls } = mercuryFetch();
      const logs: string[] = [];
      const app = buildAppAs(board(companyId), fn, logs);

      const options = await request(app).get(`/api/companies/${companyId}/finance/mercury/infisical`);
      expect(options.status).toBe(200);
      expect(options.body.configured).toBe(true);
      expect(options.body.secrets).toEqual([
        { externalRef: "infisical://proj-invented/prod/OTHER_KEY", name: "OTHER_KEY", path: "/OTHER_KEY" },
        { externalRef: "infisical://proj-invented/prod/finance/MERCURY_API_TOKEN", name: "MERCURY_API_TOKEN", path: "/finance/MERCURY_API_TOKEN" },
      ]);
      expect(JSON.stringify(options.body)).not.toContain("should-never-be-copied");

      const link = await request(app).put(`/api/companies/${companyId}/finance/mercury/infisical`)
        .send({ externalRef: "infisical://proj-invented/prod/finance/MERCURY_API_TOKEN" });
      expect(link.status).toBe(200);
      expect(link.body.connection).toMatchObject({ provider: "mercury", connected: true, accountCount: 1 });
      // Mercury was called with the token read from Infisical, and only with GET.
      expect(calls.every(c => c.method === "GET")).toBe(true);
      expect(calls[0]!.headers).toMatchObject({ authorization: `Bearer ${MERCURY_TOKEN}` });

      const [row] = await db.select().from(bankConnections).where(eq(bankConnections.companyId, companyId));
      const [secret] = await db.select().from(companySecrets).where(eq(companySecrets.id, row!.credentialSecretId!));
      expect(secret).toMatchObject({
        systemPurpose: "finance_credential",
        provider: "infisical",
        managedMode: "external_reference",
        externalRef: "infisical://proj-invented/prod/finance/MERCURY_API_TOKEN",
      });
      expect(JSON.stringify(secret)).not.toContain(MERCURY_TOKEN);
      expect(JSON.stringify(link.body)).not.toContain(MERCURY_TOKEN);
      expect(logs.join("")).not.toContain(MERCURY_TOKEN);
      // Paperclip never wrote to Infisical.
      expect(infisicalCalls.some(c => c.includes("secrets/raw/") && !c.includes("MERCURY_API_TOKEN"))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      for (const name of INFISICAL_ENV_NAMES) vi.stubEnv(name, "");
      infisicalProvider.clearCache();
    }
  });

  it("refuses an Infisical secret Mercury doesn't accept, and keeps nothing", async () => {
    const companyId = await company();
    const removed: string[] = [];
    const fakeSecrets = {
      createSystemSecret: vi.fn(async () => ({ id: "sec-invented" })),
      resolveSystemSecretValue: vi.fn(async () => "not-a-mercury-token"),
      remove: vi.fn(async (id: string) => { removed.push(id); }),
    };
    const svc = financeService(db, {
      fetchImpl: mockFetch(() => new Response("unauthorized", { status: 401 })).fn,
      secrets: fakeSecrets as never,
      infisical: { descriptor: () => ({ configured: true }) as never, listRemoteSecrets: vi.fn() },
      now: () => clock,
    });
    await expect(svc.linkMercuryFromInfisical({
      companyId, userId: "board-owner", externalRef: "infisical://proj-invented/prod/finance/WRONG",
    })).rejects.toThrow();
    expect(removed).toEqual(["sec-invented"]);
    expect(await db.select().from(bankConnections)).toEqual([]);
    await expect(svc.linkMercuryFromInfisical({
      companyId, userId: "board-owner", externalRef: "/finance/WRONG",
    })).rejects.toThrow(/Pick a secret/);
  });

  it("lets only granted agents read, and never lets an agent connect or sync", async () => {
    const companyId = await company();
    await financeService(db, { fetchImpl: mercuryFetch().fn, now: () => clock })
      .connectMercury({ companyId, userId: "board-owner", apiKey: MERCURY_TOKEN });
    const granted = randomUUID();
    const plain = randomUUID();
    await db.insert(agents).values([
      { id: granted, companyId, name: "Bookkeeper", role: "worker", status: "idle", adapterType: "process", permissions: { canReadFinance: true } },
      { id: plain, companyId, name: "Coder", role: "engineer", status: "idle", adapterType: "process" },
    ]);
    const neverCalled = mockFetch(() => { throw new Error("no provider call expected"); });
    const asAgent = (agentId: string, inCompany = companyId) =>
      buildAppAs({ type: "agent", agentId, companyId: inCompany, source: "agent_key" }, neverCalled.fn);

    const ok = asAgent(granted);
    expect((await request(ok).get(`/api/companies/${companyId}/finance/accounts`)).body.accounts).toHaveLength(1);
    expect((await request(ok).get(`/api/companies/${companyId}/finance/transactions`)).status).toBe(200);
    expect((await request(ok).get(`/api/companies/${companyId}/finance/credit-scores`)).status).toBe(200);
    expect((await request(ok).get(`/api/companies/${companyId}/finance/connections`)).status).toBe(403);
    expect((await request(ok).post(`/api/companies/${companyId}/finance/sync`).send({})).status).toBe(403);
    expect((await request(ok).put(`/api/companies/${companyId}/finance/mercury`).send({ apiKey: MERCURY_TOKEN })).status).toBe(403);
    expect((await request(ok).delete(`/api/companies/${companyId}/finance/mercury`)).status).toBe(403);

    const denied = asAgent(plain);
    const res = await request(denied).get(`/api/companies/${companyId}/finance/accounts`);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/granted Finance/);
    expect((await request(denied).get(`/api/companies/${companyId}/finance/transactions`)).status).toBe(403);
    expect((await request(asAgent(granted, randomUUID())).get(`/api/companies/${companyId}/finance/accounts`)).status).toBe(403);
    expect(neverCalled.calls).toEqual([]);
  });

  it("stores CreditWise scores from the inbox's Gmail once per message", async () => {
    const companyId = await company();
    await db.insert(externalInboxSources).values({ companyId, userId: "board-owner", source: "gmail", account: "seb@example.com", enabled: true });
    const run: GogRunner = async () => JSON.stringify([
      { id: "msg-a", from: "CreditWise <creditwise@notification.capitalone.com>", subject: "Your Experian credit score has changed", date: "2026-11-24T09:00:00Z", body: "Sign in to see it." },
      { id: "msg-b", from: "CreditWise <creditwise@notification.capitalone.com>", subject: "Your TransUnion credit score went down", date: "2026-11-23T09:00:00Z", body: "Your TransUnion credit score went down 6 points to 719." },
    ]);
    const svc = financeService(db, { runGog: run, now: () => clock });
    await svc.syncCreditScores(companyId);
    await svc.syncCreditScores(companyId);
    const summary = await svc.creditScoreSummary(companyId);
    expect(summary.entries.map(e => [e.bureau, e.score, e.change])).toEqual([["Experian", null, null], ["TransUnion", 719, -6]]);
    expect(summary.latest.map(e => [e.bureau, e.score])).toEqual([["TransUnion", 719]]);
    expect(summary).toMatchObject({ gmailAccounts: 1, lastError: null, lastSyncedAt: clock.toISOString() });
  });
});
