import { describe, expect, it } from "vitest";
import {
  canSubmitGenericConnect,
  customHeaderError,
  defaultGenericMcpName,
  endpointHost,
  genericConnectGuidance,
  genericConnectPayload,
  genericGuidanceFormPatch,
  newCustomHeaderRow,
  oauthCallbackUrlForBrowser,
  resolveGenericDraftResumeId,
  type GenericConnectDraft,
} from "./generic-mcp-connect";

function draft(overrides: Partial<GenericConnectDraft> = {}): GenericConnectDraft {
  return {
    link: "https://mcp.example.test/mcp",
    name: "Example",
    authMode: "auto",
    needsKey: false,
    keyValue: "",
    headers: [newCustomHeaderRow()],
    oauthClientId: "",
    oauthClientSecret: "",
    ...overrides,
  };
}

describe("endpointHost", () => {
  it("returns the host so the operator can see whose server this is", () => {
    expect(endpointHost("https://mcp.example.test/mcp?project_id=1")).toBe("mcp.example.test");
    expect(endpointHost("http://127.0.0.1:8848/mcp")).toBe("127.0.0.1:8848");
  });

  it("returns null for anything that isn't a URL", () => {
    expect(endpointHost("not a url")).toBeNull();
    expect(endpointHost("")).toBeNull();
  });
});

describe("oauthCallbackUrlForBrowser", () => {
  it("prefers the callback URL advertised by the server", () => {
    expect(oauthCallbackUrlForBrowser(
      "http://localhost:3000",
      "https://paperclip.example.test/api/tools/oauth/callback",
    )).toBe("https://paperclip.example.test/api/tools/oauth/callback");
  });

  it("uses localhost for local HTTP callbacks to match the API authorization request", () => {
    expect(oauthCallbackUrlForBrowser("http://127.0.0.1:3200")).toBe(
      "http://localhost:3200/api/tools/oauth/callback",
    );
    expect(oauthCallbackUrlForBrowser("http://[::1]:3200")).toBe(
      "http://localhost:3200/api/tools/oauth/callback",
    );
  });

  it("preserves public HTTPS origins", () => {
    expect(oauthCallbackUrlForBrowser("https://paperclip.example.test")).toBe(
      "https://paperclip.example.test/api/tools/oauth/callback",
    );
  });
});

describe("defaultGenericMcpName", () => {
  it("keeps the port and path so endpoints on one host get distinct names", () => {
    expect(defaultGenericMcpName("http://127.0.0.1:47399/mcp"))
      .toBe("127.0.0.1:47399/mcp");
    expect(defaultGenericMcpName("http://127.0.0.1:47400/analytics/mcp"))
      .toBe("127.0.0.1:47400/analytics/mcp");
  });

  it("does not copy a potentially secret query string into the name", () => {
    expect(defaultGenericMcpName("https://www.example.test/mcp?token=secret"))
      .toBe("example.test/mcp");
  });

  it("names another Paperclip after the instance it reaches, distinctive part first", () => {
    expect(defaultGenericMcpName("https://acme.paperclip.app/mcp/paperclip")).toBe("acme Paperclip");
    expect(defaultGenericMcpName("http://localhost:3101/mcp/paperclip")).toBe("localhost-3101 Paperclip");
  });
});

describe("genericConnectGuidance", () => {
  it("names the URL as the thing to fix for invalid, unsafe and unreachable endpoints", () => {
    for (const code of [
      "mcp_remote_url_invalid",
      "remote_http_private_endpoint",
      "remote_http_dns_failed",
      "remote_http_connect_failed",
      "remote_http_response_timeout",
      "oauth_metadata_failed",
      "oauth_redirect_rejected",
      "oauth_redirect_limit",
      "mcp_remote_http_error",
      "mcp_catalog_error",
      "runtime_error",
    ]) {
      expect(genericConnectGuidance(code, null).focus, code).toBe("url");
    }
  });

  it("names the credentials for a challenge with no discoverable sign-in", () => {
    const guidance = genericConnectGuidance("oauth_challenge", null);
    expect(guidance.focus).toBe("credentials");
    expect(guidance.body).toContain("key or headers its docs list below");
  });

  it("explains callback URL rejection during automatic sign-in setup and focuses browser sign-in client fields", () => {
    const guidance = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      "The authorization server rejected Paperclip's callback URL.",
      { providerError: "invalid_redirect_uri", upstreamStatus: 400 },
    );
    expect(guidance.focus).toBe("oauth_client");
    expect(guidance.title).toContain("callback URL");
    expect(guidance.body).toContain("allowlist");
    expect(guidance.body).toContain("client ID");
  });

  it("handles other DCR provider errors, transient HTTP statuses, and manual client codes clearly", () => {
    const metadataRejected = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      "The authorization server rejected Paperclip's registration metadata.",
      { providerError: "invalid_client_metadata", upstreamStatus: 400 },
    );
    expect(metadataRejected.focus).toBe("oauth_client");
    expect(metadataRejected.body).toContain("callback URL below");

    const accessDenied = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      "The authorization server refused dynamic client registration.",
      { providerError: "access_denied", upstreamStatus: 403 },
    );
    expect(accessDenied.focus).toBe("oauth_client");
    expect(accessDenied.body).toContain("client ID");

    const providerOutage = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      "The authorization server failed during client registration.",
      { providerError: "server_error", upstreamStatus: 500 },
    );
    expect(providerOutage.focus).toBe("none");
    expect(providerOutage.title).toContain("sign-in service");

    const upstream5xx = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      "The authorization server failed during client registration.",
      { upstreamStatus: 503 },
    );
    expect(upstream5xx.focus).toBe("none");

    const rateLimited = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      "The authorization server rate-limited client registration.",
      { upstreamStatus: 429 },
    );
    expect(rateLimited.focus).toBe("none");
    expect(rateLimited.title).toContain("rate-limiting");
    expect(rateLimited.body).toContain("Wait a moment and try again");

    for (const status of [408, 425]) {
      const transient4xx = genericConnectGuidance(
        "oauth_dynamic_client_registration_failed",
        "The authorization server failed during client registration.",
        { upstreamStatus: status },
      );
      expect(transient4xx.focus, String(status)).toBe("none");
      expect(transient4xx.body, String(status)).toContain("Try again shortly");
    }

    const generic4xx = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      "The authorization server rejected client registration.",
      { upstreamStatus: 403 },
    );
    expect(generic4xx.focus).toBe("oauth_client");

    for (const code of [
      "oauth_dcr_response_invalid",
      "oauth_dcr_not_supported",
      "oauth_dcr_client_auth_unsupported",
      "oauth_client_registration_unavailable",
      "oauth_client_not_configured",
      "oauth_manual_client_required",
      "oauth_manual_client_rebinding_required",
    ]) {
      expect(genericConnectGuidance(code, null).focus, code).toBe("oauth_client");
    }

    expect(genericConnectGuidance("oauth_pkce_s256_required", null).focus).toBe("credentials");
    expect(genericConnectGuidance("oauth_token_exchange_failed", null).focus).toBe("none");
    expect(genericConnectGuidance("oauth_access_token_missing", null).focus).toBe("none");
  });

  it("points at the deployment when Paperclip itself has no public HTTPS address", () => {
    expect(genericConnectGuidance("oauth_redirect_origin_unsupported", null).focus).toBe("deployment");
  });

  it("does not ask the operator to resolve an internal name conflict", () => {
    const guidance = genericConnectGuidance("tool_access_name_conflict", null);
    expect(guidance).toMatchObject({ title: "Paperclip couldn’t name this connection", focus: "none" });
    expect(guidance.body).not.toContain("different name");
  });

  it("passes a rejected header's own message through", () => {
    const guidance = genericConnectGuidance(
      "mcp_header_rejected",
      'Paperclip manages the "Host" header and cannot send a custom value for it.',
    );
    expect(guidance.body).toContain('"Host"');
    expect(guidance.focus).toBe("credentials");
  });

  it("falls back to the server's message for an unrecognised code", () => {
    expect(genericConnectGuidance("something_new", "Upstream said no.").body).toBe("Upstream said no.");
    expect(genericConnectGuidance(null, null).body).toContain("Check it and try again");
  });
});

describe("genericGuidanceFormPatch", () => {
  it("expands Browser sign-in and disables bearer key mode for oauth_client guidance", () => {
    const guidance = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      null,
      { providerError: "invalid_redirect_uri", upstreamStatus: 400 },
    );
    expect(genericGuidanceFormPatch(guidance)).toEqual({
      guidance,
      genericOAuthPending: false,
      authMode: "oauth",
      needsKey: false,
      advancedOpen: true,
    });
  });

  it("reveals the key field for credentials guidance and leaves form controls untouched otherwise", () => {
    const credGuidance = genericConnectGuidance("oauth_challenge", null);
    expect(genericGuidanceFormPatch(credGuidance)).toEqual({
      guidance: credGuidance,
      genericOAuthPending: false,
      needsKey: true,
      advancedOpen: true,
    });

    const urlGuidance = genericConnectGuidance("oauth_metadata_failed", null);
    expect(genericGuidanceFormPatch(urlGuidance)).toEqual({
      guidance: urlGuidance,
      genericOAuthPending: false,
    });
  });
});

describe("resolveGenericDraftResumeId", () => {
  const savedDraft = {
    connectionId: "conn-draft-1",
    linkUrl: "https://mcp.dreamdata.io/mcp",
    companyId: "company-1",
    grantKind: "user" as const,
    subjectAgentId: null,
  };

  it("resumes the saved draft when retrying the same URL, company, and access choice", () => {
    expect(resolveGenericDraftResumeId({
      resumeConnectionId: null,
      reconnectConnectionId: null,
      savedDraft,
      linkUrl: " https://mcp.dreamdata.io/mcp ",
      companyId: "company-1",
      grantKind: "user",
      subjectAgentId: null,
    })).toBe("conn-draft-1");
  });

  it("starts a fresh draft when credential ownership or dedicated agent changes", () => {
    expect(resolveGenericDraftResumeId({
      resumeConnectionId: null,
      reconnectConnectionId: null,
      savedDraft,
      linkUrl: "https://mcp.dreamdata.io/mcp",
      companyId: "company-1",
      grantKind: "organization",
      subjectAgentId: null,
    })).toBeNull();

    const agentDraft = {
      connectionId: "conn-agent-draft",
      linkUrl: "https://mcp.dreamdata.io/mcp",
      companyId: "company-1",
      grantKind: "agent" as const,
      subjectAgentId: "agent-1",
    };
    expect(resolveGenericDraftResumeId({
      resumeConnectionId: null,
      reconnectConnectionId: null,
      savedDraft: agentDraft,
      linkUrl: "https://mcp.dreamdata.io/mcp",
      companyId: "company-1",
      grantKind: "agent",
      subjectAgentId: "agent-1",
    })).toBe("conn-agent-draft");

    expect(resolveGenericDraftResumeId({
      resumeConnectionId: null,
      reconnectConnectionId: null,
      savedDraft: agentDraft,
      linkUrl: "https://mcp.dreamdata.io/mcp",
      companyId: "company-1",
      grantKind: "agent",
      subjectAgentId: "agent-2",
    })).toBeNull();
  });

  it("prefers an explicit resumeConnectionId and skips draft resume during reconnects or URL/company changes", () => {
    expect(resolveGenericDraftResumeId({
      resumeConnectionId: "conn-route-resume",
      reconnectConnectionId: null,
      savedDraft,
      linkUrl: "https://mcp.dreamdata.io/mcp",
      companyId: "company-1",
      grantKind: "organization",
      subjectAgentId: null,
    })).toBe("conn-route-resume");

    expect(resolveGenericDraftResumeId({
      resumeConnectionId: null,
      reconnectConnectionId: "conn-active-1",
      savedDraft,
      linkUrl: "https://mcp.dreamdata.io/mcp",
      companyId: "company-1",
      grantKind: "user",
      subjectAgentId: null,
    })).toBeNull();

    expect(resolveGenericDraftResumeId({
      resumeConnectionId: null,
      reconnectConnectionId: null,
      savedDraft,
      linkUrl: "https://mcp.other.io/mcp",
      companyId: "company-1",
      grantKind: "user",
      subjectAgentId: null,
    })).toBeNull();

    expect(resolveGenericDraftResumeId({
      resumeConnectionId: null,
      reconnectConnectionId: null,
      savedDraft,
      linkUrl: "https://mcp.dreamdata.io/mcp",
      companyId: "company-2",
      grantKind: "user",
      subjectAgentId: null,
    })).toBeNull();
  });
});

describe("customHeaderError", () => {
  it("accepts a filled row and ignores a blank one", () => {
    expect(customHeaderError([
      { id: "a", name: "X-Api-Key", value: "abc" },
      { id: "b", name: "", value: "" },
    ])).toBeNull();
  });

  it("rejects headers Paperclip refuses to send", () => {
    expect(customHeaderError([{ id: "a", name: "Host", value: "evil.example" }]))
      .toContain('Paperclip manages the "Host" header');
  });

  it("rejects a value that would split the request", () => {
    expect(customHeaderError([{ id: "a", name: "X-Api-Key", value: "abc\r\nX-Injected: 1" }]))
      .toContain("line breaks");
  });

  it("asks for a value on a half-filled row and flags duplicates", () => {
    expect(customHeaderError([{ id: "a", name: "X-Api-Key", value: "" }]))
      .toContain('Add a value for "X-Api-Key"');
    expect(customHeaderError([
      { id: "a", name: "X-Api-Key", value: "one" },
      { id: "b", name: "x-api-key", value: "two" },
    ])).toContain("listed twice");
  });
});

describe("genericConnectPayload", () => {
  it("sends nothing but the link on the simplest path", () => {
    expect(genericConnectPayload(draft())).toEqual({
      link: "https://mcp.example.test/mcp",
      name: "Example",
    });
  });

  it("omits authMode on the simple path so the server probes and decides", () => {
    const payload = genericConnectPayload(draft({ needsKey: true, keyValue: "abc" }));
    expect(payload.authMode).toBeUndefined();
    expect(payload.credentialValues).toEqual({ "credentials.authorization": "abc" });
  });

  it("sends the explicit sign-in mode the operator chose", () => {
    expect(genericConnectPayload(draft({ authMode: "none" }))).toMatchObject({ authMode: "none" });
    expect(genericConnectPayload(draft({ authMode: "bearer", keyValue: " abc " })))
      .toMatchObject({ authMode: "bearer", credentialValues: { "credentials.authorization": "abc" } });
  });

  it("maps custom headers to headers.* credential paths", () => {
    const payload = genericConnectPayload(draft({
      authMode: "custom_headers",
      headers: [
        { id: "a", name: " X-Api-Key ", value: "phx_secret" },
        { id: "b", name: "X-Project", value: "12345" },
        { id: "c", name: "", value: "" },
      ],
    }));
    expect(payload.credentialValues).toEqual({
      "headers.X-Api-Key": "phx_secret",
      "headers.X-Project": "12345",
    });
  });

  it("only sends a preregistered client when the operator supplied one", () => {
    expect(genericConnectPayload(draft({ authMode: "oauth" })).oauthClient).toBeUndefined();
    expect(genericConnectPayload(draft({ authMode: "oauth", oauthClientId: "cid" })).oauthClient)
      .toEqual({ clientId: "cid" });
    expect(genericConnectPayload(draft({
      authMode: "oauth",
      oauthClientId: "cid",
      oauthClientSecret: "shh",
    })).oauthClient).toEqual({ clientId: "cid", clientSecret: "shh" });
  });

  it("does not carry a bearer key into a custom-header or no-auth submission", () => {
    // Switching modes must not leak a value the operator typed under a different
    // one — the wizard clears it, and the payload builder does not resurrect it.
    expect(genericConnectPayload(draft({ authMode: "custom_headers", keyValue: "stale" })).credentialValues)
      .toBeUndefined();
    expect(genericConnectPayload(draft({ authMode: "none", keyValue: "stale" })).credentialValues)
      .toBeUndefined();
  });
});

describe("canSubmitGenericConnect", () => {
  it("needs a link", () => {
    expect(canSubmitGenericConnect(draft({ link: "" }))).toBe(false);
  });

  it("lets the simple no-key path through and holds the yes-key path until a key is typed", () => {
    expect(canSubmitGenericConnect(draft())).toBe(true);
    expect(canSubmitGenericConnect(draft({ needsKey: true }))).toBe(false);
    expect(canSubmitGenericConnect(draft({ needsKey: true, keyValue: "abc" }))).toBe(true);
  });

  it("requires a key for the explicit bearer mode", () => {
    expect(canSubmitGenericConnect(draft({ authMode: "bearer" }))).toBe(false);
    expect(canSubmitGenericConnect(draft({ authMode: "bearer", keyValue: "abc" }))).toBe(true);
  });

  it("requires at least one valid header for custom-header mode", () => {
    expect(canSubmitGenericConnect(draft({ authMode: "custom_headers" }))).toBe(false);
    expect(canSubmitGenericConnect(draft({
      authMode: "custom_headers",
      headers: [{ id: "a", name: "X-Api-Key", value: "abc" }],
    }))).toBe(true);
    expect(canSubmitGenericConnect(draft({
      authMode: "custom_headers",
      headers: [{ id: "a", name: "Host", value: "abc" }],
    }))).toBe(false);
  });

  it("allows no-auth and browser sign-in without any value", () => {
    expect(canSubmitGenericConnect(draft({ authMode: "none" }))).toBe(true);
    expect(canSubmitGenericConnect(draft({ authMode: "oauth" }))).toBe(true);
  });
});
