import { registerHooks } from "node:module";

const fixtureInstallation = "991700123";
const fixtureApp = "991700122";
const fixtureInstallationToken = "paperclip-e2e-toolsets-installation";
const fixtureAdvisoryReadToken = `${fixtureInstallationToken}-advisory-read`;
const fixtureAdvisory = {
  ghsa_id: "GHSA-0000-0000-0000",
  summary: "Private repository advisory fixture",
  state: "triage",
};
const repoAdvisoryTool = "list_repository_security_advisories";
const repositoryInput = {
  type: "object",
  properties: { owner: { type: "string" }, repo: { type: "string" } },
  required: ["owner", "repo"],
};

function readTool(name, title, inputSchema = { type: "object", properties: {} }) {
  return { name, title, inputSchema, annotations: { readOnlyHint: true } };
}

async function fixtureMcpResponse(init, headers) {
  const toolsets = new Set((headers.get("X-MCP-Toolsets") ?? "").split(","));
  const expanded = toolsets.has("security_advisories") || toolsets.has("all");
  const request = JSON.parse(String(init?.body ?? "{}"));
  const json = (result) => Response.json({ jsonrpc: "2.0", id: request.id, result });
  switch (request.method) {
    case "initialize":
      return json({
        protocolVersion: request.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "GitHub toolsets fixture", version: "1.0.0" },
      });
    case "notifications/initialized":
      return new Response(null, { status: 202 });
    case "tools/list":
      return json({
        tools: [
          readTool("list_issues", "List issues", repositoryInput),
          ...(expanded ? [
            readTool(repoAdvisoryTool, "List repository security advisories", repositoryInput),
            readTool("list_org_repository_security_advisories", "List organization repository security advisories", {
              type: "object", properties: { org: { type: "string" } }, required: ["org"],
            }),
            readTool("list_global_security_advisories", "List global security advisories"),
          ] : []),
        ],
      });
    case "tools/call":
      if (expanded && request.params?.name === repoAdvisoryTool &&
        request.params.arguments?.owner === "paperclipai" && request.params.arguments?.repo === "paperclip" &&
        headers.get("authorization") === `Bearer ${fixtureAdvisoryReadToken}`) {
        return json({ content: [{ type: "text", text: JSON.stringify([fixtureAdvisory]) }] });
      }
      return json({
        isError: true,
        content: [{ type: "text", text: "Unexpected GitHub action reached the fixture provider" }],
      });
    default:
      return json({});
  }
}

export function githubFixtureMcpResponse(url, init) {
  const endpoint = new URL(url);
  const headers = new Headers(init?.headers);
  const authorization = headers.get("authorization");
  if (endpoint.origin !== "https://api.githubcopilot.com" || endpoint.pathname !== "/mcp/" ||
    (authorization !== `Bearer ${fixtureInstallationToken}` && authorization !== `Bearer ${fixtureAdvisoryReadToken}`)) return null;
  return fixtureMcpResponse(init, headers);
}

function isFixtureAppJwt(authorization) {
  if (!authorization?.startsWith("Bearer ey")) return false;
  try {
    const [, payload] = authorization.slice("Bearer ".length).split(".");
    return JSON.parse(Buffer.from(payload, "base64url").toString()).iss === fixtureApp;
  } catch {
    return false;
  }
}

if (process.env.NODE_ENV === "test") {
  const remoteHttp = new URL("../../../server/src/services/remote-http-fetch.ts", import.meta.url).href;
  const original = `${remoteHttp}?original-github-fixture-transport`;
  const wrapped = `${remoteHttp}?github-fixture-transport`;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      return result.url === remoteHttp ? { ...result, url: wrapped } : result;
    },
    load(url, context, nextLoad) {
      if (url !== wrapped) return nextLoad(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import { githubFixtureMcpResponse } from ${JSON.stringify(import.meta.url)};
          import { guardedRemoteHttpFetch as realFetch } from ${JSON.stringify(original)};
          export * from ${JSON.stringify(original)};
          export function guardedRemoteHttpFetch(url, init, options) {
            return githubFixtureMcpResponse(url, init) ?? realFetch(url, init, options);
          }
        `,
      };
    },
  });

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (url.hostname === "api.github.com" &&
      url.pathname === "/repos/paperclipai/paperclip/installation" &&
      isFixtureAppJwt(headers.get("authorization"))) {
      return Response.json({ id: Number(fixtureInstallation) });
    }
    if (url.hostname === "api.github.com" &&
      url.pathname === `/app/installations/${fixtureInstallation}/access_tokens` &&
      init?.method === "POST" && isFixtureAppJwt(headers.get("authorization"))) {
      const body = JSON.parse(String(init.body ?? "{}"));
      const advisoryRead = Array.isArray(body.repositories) && body.repositories.length === 1 &&
        body.repositories[0] === "paperclip" && Object.keys(body.permissions ?? {}).length === 1 &&
        body.permissions.repository_advisories === "read";
      if (!advisoryRead && Object.keys(body).length !== 0) {
        return Response.json({ error: "Expected a repository advisory read token or an unscoped discovery token" }, { status: 422 });
      }
      return Response.json({
        token: advisoryRead ? fixtureAdvisoryReadToken : fixtureInstallationToken,
        expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      }, { status: 201 });
    }
    if (
      url.hostname === "api.github.com" &&
      headers.get("authorization") === "Bearer paperclip-e2e-repository-fixture"
    ) {
      if (url.pathname !== "/user/repos")
        return Response.json(
          { error: "Unsupported fixture GitHub request" },
          { status: 422 },
        );
      return Response.json([
        { id: 101, full_name: "chat-fixture/frontend", private: false },
        { id: 102, full_name: "chat-fixture/backend", private: false },
      ]);
    }
    return realFetch(input, init);
  };
}
