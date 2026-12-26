const REQUIRED_ENVIRONMENT = [
  "INTEGRATIONS_POSTHOG_PAPERCLIP_E2E_EMAIL",
  "INTEGRATIONS_POSTHOG_PAPERCLIP_DEV_LOGIN_PASSWORD",
  "INTEGRATIONS_POSTHOG_POSTHOG_PROJECT_ID",
];
const REQUIRED_PROJECT_ID = "483530";

export class PosthogLivePreflightError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = "PosthogLivePreflightError";
    this.code = code;
    this.details = details;
  }
}

function requiredValue(environment, key) {
  const value = environment[key];
  return typeof value === "string" ? value.trim() : "";
}

export function parsePosthogLiveArguments(args = []) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--base-url" || arg === "--company-prefix" || arg === "--agent-name") {
      const value = args[index + 1];
      if (typeof value !== "string" || !value.trim() || value.startsWith("-")) {
        throw new PosthogLivePreflightError("invalid_arguments");
      }
      if (arg === "--base-url") {
        if (parsed.baseUrl !== undefined) throw new PosthogLivePreflightError("invalid_arguments");
        parsed.baseUrl = value;
      } else if (arg === "--company-prefix") {
        if (parsed.companyPrefix !== undefined) throw new PosthogLivePreflightError("invalid_arguments");
        parsed.companyPrefix = value;
      } else {
        if (parsed.agentName !== undefined) throw new PosthogLivePreflightError("invalid_arguments");
        parsed.agentName = value;
      }
      index += 1;
      continue;
    }
    if (!arg.startsWith("-") && parsed.baseUrl === undefined) {
      parsed.baseUrl = arg;
      continue;
    }
    throw new PosthogLivePreflightError("invalid_arguments");
  }
  return parsed;
}

export function preflightPosthogLive(environment = process.env, options = {}) {
  const missing = REQUIRED_ENVIRONMENT.filter((key) => requiredValue(environment, key) === "");
  if (missing.length > 0) {
    throw new PosthogLivePreflightError("missing_environment", { missing });
  }

  const baseUrlValue = typeof options.baseUrl === "string" && options.baseUrl.trim()
    ? options.baseUrl.trim()
    : requiredValue(environment, "PAPERCLIP_API_URL");
  if (!baseUrlValue) {
    throw new PosthogLivePreflightError("missing_base_url");
  }

  let baseUrl;
  try {
    baseUrl = new URL(baseUrlValue);
  } catch {
    throw new PosthogLivePreflightError("invalid_base_url");
  }
  const loopback = baseUrl.hostname === "127.0.0.1" || baseUrl.hostname === "localhost" || baseUrl.hostname === "[::1]";
  if ((baseUrl.protocol !== "https:" && !(loopback && baseUrl.protocol === "http:"))
    || baseUrl.username
    || baseUrl.password
    || baseUrl.search
    || baseUrl.hash) {
    throw new PosthogLivePreflightError("unsafe_base_url");
  }
  baseUrl.pathname = baseUrl.pathname.replace(/\/+$/, "") || "/";

  const projectId = requiredValue(environment, "INTEGRATIONS_POSTHOG_POSTHOG_PROJECT_ID");
  if (!/^\d+$/.test(projectId)) {
    throw new PosthogLivePreflightError("invalid_project_id");
  }
  if (projectId !== REQUIRED_PROJECT_ID) {
    throw new PosthogLivePreflightError("unexpected_project_id");
  }
  const email = requiredValue(environment, "INTEGRATIONS_POSTHOG_PAPERCLIP_E2E_EMAIL");
  if (!email.includes("@")) {
    throw new PosthogLivePreflightError("invalid_email");
  }
  const rawCompanyPrefix = typeof options.companyPrefix === "string" && options.companyPrefix.trim()
    ? options.companyPrefix.trim()
    : requiredValue(environment, "PAPERCLIP_SMOKE_COMPANY_PREFIX");
  if (!rawCompanyPrefix) {
    throw new PosthogLivePreflightError("missing_company_prefix");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(rawCompanyPrefix)) {
    throw new PosthogLivePreflightError("invalid_company_prefix");
  }
  const companyPrefix = rawCompanyPrefix.toUpperCase();
  const agentName = typeof options.agentName === "string" && options.agentName.trim()
    ? options.agentName.trim()
    : requiredValue(environment, "PAPERCLIP_SMOKE_AGENT_NAME");
  if (!agentName) {
    throw new PosthogLivePreflightError("missing_agent_name");
  }

  return {
    baseUrl: baseUrl.origin,
    email,
    password: environment.INTEGRATIONS_POSTHOG_PAPERCLIP_DEV_LOGIN_PASSWORD,
    projectId,
    companyPrefix,
    agentName,
  };
}

export async function preparePosthogLiveSmoke({
  environment = process.env,
  baseUrl,
  companyPrefix,
  agentName,
  fetchImpl = globalThis.fetch,
  loadBrowser,
}) {
  const config = preflightPosthogLive(environment, { baseUrl, companyPrefix, agentName });
  let response;
  try {
    response = await fetchImpl(new URL("/api/health", config.baseUrl), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new PosthogLivePreflightError("health_unreachable");
  }
  if (!response.ok) {
    throw new PosthogLivePreflightError("health_http_error", { status: response.status });
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new PosthogLivePreflightError("health_invalid_json");
  }
  if (body?.status !== "ok") {
    throw new PosthogLivePreflightError("health_not_ok");
  }
  return { config, browserModule: await loadBrowser() };
}

function projectIdFrom(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  for (const key of ["projectId", "project_id", "projectID", "id"]) {
    const value = candidate[key];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return null;
}

function projectNameFrom(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  for (const key of ["projectName", "project_name", "name"]) {
    const value = candidate[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function parsedJsonString(value) {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200_000) return null;
  const candidates = [trimmed];
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) candidates.unshift(fenced[1]);
  for (const candidate of candidates) {
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Some MCP servers wrap structured JSON in prose; the regex fallback below
      // handles the small project summary without retaining that prose.
    }
  }
  return null;
}

export function extractProjectSummary(value, expectedProjectId) {
  const seen = new Set();
  const visit = (candidate, depth) => {
    if (depth > 12 || candidate === null || candidate === undefined) return null;
    if (typeof candidate === "string") {
      const parsed = parsedJsonString(candidate);
      if (parsed !== null) {
        const nested = visit(parsed, depth + 1);
        if (nested) return nested;
      }
      if (candidate.length <= 200_000) {
        const idMatch = candidate.match(/(?:project[_\s-]*id|\bid\b)["'\s:=]+([0-9]+)/i);
        if (idMatch?.[1] === expectedProjectId) {
          const nameMatch = candidate.match(/(?:project[_\s-]*name|\bname\b)["'\s:=]+["']?([^"'\n,}\]]+)/i);
          return { id: expectedProjectId, name: nameMatch?.[1]?.trim() || null };
        }
      }
      return null;
    }
    if (typeof candidate !== "object" || seen.has(candidate)) return null;
    seen.add(candidate);

    if (!Array.isArray(candidate)) {
      const id = projectIdFrom(candidate);
      if (id === expectedProjectId) {
        return { id, name: projectNameFrom(candidate) };
      }
    }
    const children = Array.isArray(candidate) ? candidate : Object.values(candidate);
    for (const child of children) {
      const found = visit(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return visit(value, 0);
}

export function parseSanitizedAgentProof(commentBody, expectedProjectId) {
  if (typeof commentBody !== "string") return null;
  const trimmed = commentBody.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  let parsed;
  try {
    parsed = JSON.parse(fenced ? fenced[1] : trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (Object.keys(parsed).sort().join(",") !== "invocationId,projectId,projectName") return null;
  if (String(parsed.projectId ?? "") !== expectedProjectId) return null;
  if (typeof parsed.projectName !== "string" || !parsed.projectName.trim()) return null;
  if (typeof parsed.invocationId !== "string" || !parsed.invocationId.trim()) return null;
  return {
    projectId: expectedProjectId,
    projectName: parsed.projectName.trim(),
    invocationId: parsed.invocationId.trim(),
  };
}

const FORBIDDEN_EVIDENCE_KEYS = /(?:password|access[_-]?token|refresh[_-]?token|authorization|cookie|oauth[_-]?code|client[_-]?secret)/i;
const FORBIDDEN_EVIDENCE_TEXT = /(?:authorization:\s*bearer|cookie:|[?&](?:code|state|token|access_token|refresh_token)=)/i;

export function assertSanitizedEvidence(value) {
  const seen = new Set();
  const visit = (candidate, path) => {
    if (candidate === null || candidate === undefined) return;
    if (typeof candidate === "string") {
      if (FORBIDDEN_EVIDENCE_TEXT.test(candidate)) {
        throw new Error(`unsafe_evidence_text:${path}`);
      }
      return;
    }
    if (typeof candidate !== "object" || seen.has(candidate)) return;
    seen.add(candidate);
    for (const [key, child] of Object.entries(candidate)) {
      if (FORBIDDEN_EVIDENCE_KEYS.test(key)) {
        throw new Error(`unsafe_evidence_key:${path}.${key}`);
      }
      visit(child, `${path}.${key}`);
    }
  };
  visit(value, "$");
}

export function preflightFailureMessage(error) {
  if (!(error instanceof PosthogLivePreflightError)) return "PostHog live smoke preflight failed.";
  if (error.code === "missing_environment") {
    return `PostHog live smoke preflight failed: missing ${error.details.missing.join(", ")}.`;
  }
  if (error.code === "health_http_error") {
    return `PostHog live smoke preflight failed: /api/health returned HTTP ${error.details.status}.`;
  }
  if (error.code === "missing_base_url") {
    return "PostHog live smoke preflight failed: pass the target Paperclip URL or run inside a Paperclip heartbeat.";
  }
  if (error.code === "missing_company_prefix") {
    return "PostHog live smoke preflight failed: pass --company-prefix <prefix> or set PAPERCLIP_SMOKE_COMPANY_PREFIX.";
  }
  if (error.code === "invalid_company_prefix") {
    return "PostHog live smoke preflight failed: company prefix must contain only letters, digits, underscores, or hyphens.";
  }
  if (error.code === "missing_agent_name") {
    return "PostHog live smoke preflight failed: pass --agent-name <name> or set PAPERCLIP_SMOKE_AGENT_NAME.";
  }
  if (error.code === "invalid_arguments") {
    return "PostHog live smoke preflight failed: expected [--base-url <url> | <url>] [--company-prefix <prefix>] [--agent-name <name>].";
  }
  return `PostHog live smoke preflight failed: ${error.code}.`;
}

export class PosthogSmokeFailure extends Error {
  constructor(checkpoint, code, details = null) {
    super(`${checkpoint}:${code}`);
    this.name = "SmokeFailure";
    this.checkpoint = checkpoint;
    this.code = code;
    this.details = details;
  }
}

export function failPosthogSmoke(checkpoint, code, details = null) {
  throw new PosthogSmokeFailure(checkpoint, code, details);
}

export async function safePageState(page, resourceFailures, paperclipOrigin) {
  let current;
  try {
    current = new URL(page.url());
  } catch {
    return { location: "invalid", resourceFailures };
  }
  const bodyText = await page.locator("body").innerText().catch(() => "");
  return {
    location: current.origin === paperclipOrigin
      ? `${current.hostname}${current.pathname}`
      : current.hostname,
    headingCount: await page.getByRole("heading").count().catch(() => 0),
    buttonCount: await page.getByRole("button").count().catch(() => 0),
    methodSignals: {
      posthogSignIn: /sign in with posthog/i.test(bodyText),
      personalApiKey: /personal api key/i.test(bodyText),
      connectApp: /connect an app/i.test(bodyText),
    },
    resourceFailures,
  };
}

async function clickVisibleButton(page, names) {
  for (const name of names) {
    for (const role of ["button", "link"]) {
      const control = page.getByRole(role, { name, exact: false }).filter({ visible: true }).first();
      if (await control.count()) {
        try {
          await control.click({ timeout: 2_000 });
          return true;
        } catch {
          // Provider pages often replace their form between locator creation
          // and click. The next loop re-reads the current DOM.
        }
      }
    }
  }
  return false;
}

async function selectPosthogCloudRegion(page) {
  const region = (process.env.POSTHOG_CLOUD_REGION || "us").trim().toLowerCase();
  if (!new Set(["us", "eu"]).has(region)) {
    failPosthogSmoke("B.oauth-callback", "unsupported_cloud_region");
  }
  const expectedHost = `${region}.posthog.com`;
  const links = page.getByRole("link");
  for (let index = 0; index < await links.count(); index += 1) {
    const link = links.nth(index);
    const href = await link.getAttribute("href");
    if (!href) continue;
    try {
      const target = new URL(href, page.url());
      if (target.hostname !== expectedHost) continue;
      await page.goto(target.toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
      return true;
    } catch {
      // The provider can replace this chooser while the link is being read.
      // The next authorization-loop iteration re-evaluates it.
    }
  }
  return false;
}

export async function completePosthogAuthorization(page, config) {
  const paperclipOrigin = new URL(config.baseUrl).origin;
  const providerTimeoutMs = Number(process.env.POSTHOG_PROVIDER_TIMEOUT_MS || 4 * 60_000);
  const deadline = Date.now() + (Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
    ? providerTimeoutMs
    : 4 * 60_000);
  let providerState = null;
  let credentialFormSubmitted = false;
  while (Date.now() < deadline) {
    let current;
    try {
      current = new URL(page.url());
    } catch {
      failPosthogSmoke("B.oauth-callback", "invalid_navigation_url");
    }
    if (current.origin === paperclipOrigin && current.pathname.includes("/apps/")) return;

    const emailInput = page.locator('input[type="email"], input[name="email"], input[autocomplete="username"]').filter({ visible: true }).first();
    const passwordInput = page.locator('input[type="password"], input[name="password"], input[autocomplete="current-password"]').filter({ visible: true }).first();
    const identityFieldVisible = await emailInput.count() > 0;
    const credentialFieldVisible = await passwordInput.count() > 0;
    const credentialForm = page.locator("form").filter({ has: passwordInput }).first();
    const submitControl = credentialForm.locator('button[type="submit"], input[type="submit"]').filter({ visible: true }).first();
    const consentControlVisible = await page.getByRole("button", {
      name: /^(?:authorize|allow|approve|grant access|accept)$/i,
    }).first().isVisible().catch(() => false);
    const bodyText = await page.locator("body").innerText().catch(() => "");
    const linkHrefs = await page.getByRole("link").evaluateAll((links) =>
      links.map((link) => link.getAttribute("href")).filter(Boolean)
    ).catch(() => []);
    const linkTargets = Array.from(new Set(linkHrefs.map((href) => {
      try {
        const target = new URL(href, current.origin);
        return `${target.hostname}${target.pathname}`;
      } catch {
        return "invalid";
      }
    })));
    providerState = {
      host: current.hostname,
      path: current.pathname.slice(0, 200),
      identityFieldVisible,
      credentialFieldVisible,
      credentialFormVisible: await credentialForm.count() > 0,
      submitControlVisible: await submitControl.count() > 0,
      submitControlDisabled: await submitControl.isDisabled().catch(() => false),
      consentControlVisible,
      alertCount: await page.getByRole("alert").count(),
      headingCount: await page.getByRole("heading").count(),
      buttonCount: await page.getByRole("button").count(),
      linkCount: await page.getByRole("link").count(),
      linkTargets,
      frameCount: page.frames().length,
      semanticSignals: {
        signIn: /\b(?:sign in|log in)\b/i.test(bodyText),
        continue: /\bcontinue\b/i.test(bodyText),
        consent: /\b(?:authorize|allow|approve|grant access|accept)\b/i.test(bodyText),
        loading: /\b(?:loading|preparing|opening|redirecting)\b/i.test(bodyText),
        workspace: /\b(?:workspace|organization|project)\b/i.test(bodyText),
        error: /\b(?:error|invalid|failed|problem|went wrong)\b/i.test(bodyText),
      },
    };
    if (current.hostname === "oauth.posthog.com" && await selectPosthogCloudRegion(page)) {
      await page.waitForTimeout(500);
      continue;
    }
    if (await emailInput.count()) {
      const currentValue = await emailInput.inputValue().catch(() => "");
      if (!currentValue) await emailInput.fill(config.email);
    }

    if (await passwordInput.count()) {
      const currentValue = await passwordInput.inputValue().catch(() => "");
      if (!currentValue) await passwordInput.fill(config.password);
      if (!credentialFormSubmitted) {
        if (await submitControl.count() && !await submitControl.isDisabled().catch(() => true)) {
          await submitControl.click({ noWaitAfter: true, timeout: 2_000 }).catch(() => {});
        } else {
          const submitted = await clickVisibleButton(page, [
            /^sign in$/i,
            /^log in$/i,
            /^login$/i,
            /^continue$/i,
            /sign in with email/i,
            /log in with email/i,
            /login with email/i,
          ]);
          if (!submitted) await passwordInput.press("Enter").catch(() => {});
        }
        credentialFormSubmitted = true;
      }
    } else if (await emailInput.count()) {
      await clickVisibleButton(page, [/^continue$/i, /^next$/i, /continue with email/i, /sign in with email/i]);
    } else {
      await clickVisibleButton(page, [
        /^authorize$/i,
        /^allow$/i,
        /^approve$/i,
        /^grant access$/i,
        /^accept$/i,
        /^continue$/i,
        /^sign in$/i,
        /^log in$/i,
      ]);
    }
    await page.waitForTimeout(500);
  }
  failPosthogSmoke("B.oauth-callback", "provider_authorization_timed_out", { providerState });
}

export async function safeScreenshot(page, outputPath, config, checkpoint) {
  const current = new URL(page.url());
  if (current.origin !== new URL(config.baseUrl).origin) failPosthogSmoke(checkpoint, "screenshot_not_on_paperclip");
  for (const queryKey of ["code", "state", "token", "access_token", "refresh_token"]) {
    if (current.searchParams.has(queryKey)) failPosthogSmoke(checkpoint, "credential_query_in_screenshot_url");
  }
  const bodyText = await page.locator("body").innerText();
  if (bodyText.includes(config.password) || /[?&](?:code|state|access_token|refresh_token)=/i.test(bodyText)) {
    failPosthogSmoke(checkpoint, "credential_material_in_screenshot");
  }
  await page.screenshot({
    path: outputPath,
    fullPage: true,
    animations: "disabled",
    mask: [page.getByText(config.email, { exact: false })],
  });
}
