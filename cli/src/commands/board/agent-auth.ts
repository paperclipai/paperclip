import pc from "picocolors";
import type { Command } from "commander";
import { AGENT_ROLES, type Agent, type AgentRole } from "@paperclipai/shared";
import { parseDurationMs, PaperclipError } from "@paperclipai/shared/sdk";
import { loginBoardCli, openUrl } from "../../client/board-auth.js";
import {
  addBoardClientOptions,
  handleBoardError,
  resolveBoardClient,
  type BoardCommonOptions,
  type ResolvedBoardClient,
} from "./client.js";
import { writeProfileRecord } from "./store.js";

interface AgentConnectOptions extends BoardCommonOptions {
  role?: string;
  ttl?: string;
  saveProfile?: string;
  revealKey?: boolean;
}

interface AgentLoginOptions extends BoardCommonOptions {
  name: string;
  role?: string;
  ttl?: string;
  saveProfile?: string;
  browser?: boolean;
}

interface AgentConnectApiResponse {
  agent?: Agent;
  agentId?: string;
  agentName?: string;
  companyId?: string;
  token?: string;
  apiKey?: string;
  key?: {
    id: string;
    name: string;
    token: string;
    createdAt?: string;
    expiresAt?: string | null;
  };
}

function shellEscape(value: string): string {
  return value.replace(/'/g, "'\"'\"'");
}

function redactApiKeyToken(token: string): string {
  const prefixMatch = /^([a-z]+_)/i.exec(token.trim());
  const prefix = prefixMatch ? prefixMatch[1]! : "";
  return `${prefix}••••••••`;
}

function buildHeadlessAgentExports(
  input: {
    apiBase: string;
    companyId: string;
    agentId: string;
    apiKey: string;
    profile: string;
  },
  opts: { revealKey?: boolean } = {},
): string {
  const lines = [
    `export PAPERCLIP_API_URL='${shellEscape(input.apiBase)}'`,
    `export PAPERCLIP_COMPANY_ID='${shellEscape(input.companyId)}'`,
    `export PAPERCLIP_AGENT_ID='${shellEscape(input.agentId)}'`,
  ];
  if (opts.revealKey) {
    lines.push(`export PAPERCLIP_API_KEY='${shellEscape(input.apiKey)}'`);
  } else {
    lines.push(`# PAPERCLIP_API_KEY='${redactApiKeyToken(input.apiKey)}' (redacted; stored in local profile)`);
  }
  lines.push(`export PAPERCLIP_PROFILE='${shellEscape(input.profile)}'`);
  return lines.join("\n");
}

function normalizeAgentRole(rawRole?: string): AgentRole {
  const candidate = rawRole?.trim().toLowerCase() ?? "";
  if ((AGENT_ROLES as readonly string[]).includes(candidate)) {
    return candidate as AgentRole;
  }
  return "general";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectHeadlessAgentWithClient(
  resolved: ResolvedBoardClient,
  input: {
    name: string;
    role?: string;
    ttl?: string;
    saveProfile?: string;
  },
): Promise<{
  profile: string;
  profilePath: string;
  agentId: string;
  agentName: string;
  companyId: string;
  apiBase: string;
  apiKey: string;
  keyId?: string;
  expiresAt?: string | null;
}> {
  const companyId = await resolved.resolveCompanyId();
  const profileName = (input.saveProfile?.trim() || input.name.trim());
  const ttlSec = input.ttl ? Math.max(1, Math.round(parseDurationMs(input.ttl) / 1000)) : undefined;

  let agentId: string | undefined;
  let agentName = input.name.trim();
  let apiKey: string | undefined;
  let keyId: string | undefined;
  let expiresAt: string | null | undefined;

  try {
    const connected = await resolved.requestJson<AgentConnectApiResponse>(
      `/api/companies/${encodeURIComponent(companyId)}/agents/connect`,
      {
        method: "POST",
        body: JSON.stringify({
          name: agentName,
          ...(input.role ? { role: input.role } : {}),
          ...(ttlSec !== undefined ? { ttlSec } : {}),
        }),
      },
    );
    agentId = connected.agent?.id ?? connected.agentId;
    agentName = connected.agent?.name ?? connected.agentName ?? agentName;
    apiKey = connected.key?.token ?? connected.apiKey ?? connected.token;
    keyId = connected.key?.id;
    expiresAt = connected.key?.expiresAt;
  } catch (err) {
    if (!(err instanceof PaperclipError) || err.status !== 404) {
      throw err;
    }
  }

  if (!agentId || !apiKey) {
    const existingAgents = await resolved.requestJson<Agent[]>(
      `/api/companies/${encodeURIComponent(companyId)}/agents`,
      { method: "GET" },
    );
    const lower = agentName.toLowerCase();
    let target = (existingAgents ?? []).find(
      (a) => a.name.toLowerCase() === lower || a.urlKey?.toLowerCase() === lower,
    );

    if (!target) {
      target = await resolved.requestJson<Agent>(
        `/api/companies/${encodeURIComponent(companyId)}/agents`,
        {
          method: "POST",
          body: JSON.stringify({
            name: agentName,
            role: normalizeAgentRole(input.role),
            adapterType: "headless",
          }),
        },
      );
    }

    const keyName = `cli-${profileName}-${new Date().toISOString().replaceAll(":", "-")}`;
    const createdKey = await resolved.requestJson<{
      id: string;
      name: string;
      token: string;
      createdAt: string;
      expiresAt?: string | null;
    }>(`/api/agents/${encodeURIComponent(target.id)}/keys`, {
      method: "POST",
      body: JSON.stringify({
        name: keyName,
        ...(ttlSec !== undefined ? { ttlSec } : {}),
      }),
    });

    agentId = target.id;
    agentName = target.name;
    apiKey = createdKey.token;
    keyId = createdKey.id;
    expiresAt = createdKey.expiresAt ?? null;
  }

  const profilePath = writeProfileRecord(profileName, {
    agentId,
    agentName,
    companyId,
    apiBase: resolved.apiBase,
    apiKey,
    ...(input.role ? { role: input.role } : {}),
  });

  return {
    profile: profileName,
    profilePath,
    agentId,
    agentName,
    companyId,
    apiBase: resolved.apiBase,
    apiKey,
    keyId,
    expiresAt,
  };
}

export async function handleBoardWhoami(opts: BoardCommonOptions): Promise<void> {
  const resolved = resolveBoardClient(opts);
  const info = await resolved.client.whoami();
  if (resolved.json) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  console.log(`${pc.bold("API:")}       ${info.apiBase}`);
  console.log(`${pc.bold("Company:")}   ${info.companyName} [${info.companyPrefix}] (${info.companyId})`);
  const principalDetail = info.agentId
    ? `agent @${info.agentName ?? info.agentId}`
    : info.actorProfile
      ? `${info.principalType} (profile=${info.actorProfile}${info.userId ? `, user=${info.userId}` : ""})`
      : `${info.principalType}${info.userId ? ` (user=${info.userId})` : ""}`;
  console.log(`${pc.bold("Principal:")} ${principalDetail}`);
  console.log(`${pc.bold("Policy:")}    ${info.agentIdentityPolicy}`);
  if (info.scopes) {
    console.log(`${pc.bold("Scopes:")}    ${JSON.stringify(info.scopes)}`);
  }
}

function buildSafeAgentLoginJson(connected: {
  profile: string;
  profilePath: string;
  agentId: string;
  agentName: string;
  companyId: string;
  apiBase: string;
  keyId?: string | null;
  expiresAt?: string | null;
}) {
  return {
    ok: true,
    profile: connected.profile,
    profilePath: connected.profilePath,
    agentId: connected.agentId,
    agentName: connected.agentName,
    companyId: connected.companyId,
    apiBase: connected.apiBase,
    ...(connected.keyId !== undefined ? { keyId: connected.keyId } : {}),
    ...(connected.expiresAt !== undefined ? { expiresAt: connected.expiresAt } : {}),
  };
}

export function registerBoardAgentAuthCommands(agentCmd: Command): void {
  addBoardClientOptions(
    agentCmd
      .command("connect")
      .description("Create or reuse a headless agent, mint an API key, and store a local profile")
      .argument("<name>", "Agent name / profile name")
      .option("--role <role>", "Agent role (e.g. worker, security, engineer, general)", "general")
      .option("--ttl <duration>", "Key TTL duration (e.g. 7d, 24h)")
      .option("--save-profile <name>", "Local profile filename under ~/.paperclip/profiles/ (defaults to <name>)")
      .option("--reveal-key", "Print the unredacted PAPERCLIP_API_KEY to stdout")
      .action(async (name: string, opts: AgentConnectOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const result = await connectHeadlessAgentWithClient(resolved, {
            name,
            role: opts.role,
            ttl: opts.ttl,
            saveProfile: opts.saveProfile,
          });
          const exportsText = buildHeadlessAgentExports(result, { revealKey: opts.revealKey });
          const displayedToken = opts.revealKey
            ? result.apiKey
            : redactApiKeyToken(result.apiKey);
          if (resolved.json) {
            console.log(
              JSON.stringify(
                {
                  ok: true,
                  profile: result.profile,
                  profilePath: result.profilePath,
                  agentId: result.agentId,
                  agentName: result.agentName,
                  companyId: result.companyId,
                  apiBase: result.apiBase,
                  key: {
                    id: result.keyId ?? null,
                    token: displayedToken,
                    redacted: !opts.revealKey,
                    expiresAt: result.expiresAt ?? null,
                  },
                  exports: exportsText,
                },
                null,
                2,
              ),
            );
            return;
          }

          console.log(`# Saved agent profile '${result.profile}' to ${result.profilePath}`);
          console.log(exportsText);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
    { includeCompany: true },
  );

  addBoardClientOptions(
    agentCmd
      .command("login")
      .description("Provision a headless agent API key via browser approval")
      .requiredOption("--name <name>", "Agent name to create or connect")
      .option("--role <role>", "Agent role", "general")
      .option("--ttl <duration>", "Key TTL duration (e.g. 7d)")
      .option("--save-profile <name>", "Local profile filename (defaults to --name)")
      .option("--no-browser", "Do not attempt to open a browser automatically")
      .action(async (opts: AgentLoginOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const profileName = opts.saveProfile?.trim() || opts.name.trim();
          let requestedCompanyId: string | null = null;
          if (opts.company || opts.companyId) {
            try {
              requestedCompanyId = await resolved.resolveCompanyId();
            } catch {
              requestedCompanyId = (opts.company ?? opts.companyId)?.trim() ?? null;
            }
          }

          let directAgentChallengeSupported = true;
          let challengeResponse: {
            id: string;
            token: string;
            boardApiToken?: string;
            approvalPath: string;
            approvalUrl: string | null;
            pollPath: string;
            expiresAt: string;
            suggestedPollIntervalMs: number;
          } | null = null;

          try {
            challengeResponse = await resolved.requestJson("/api/cli-auth/challenges", {
              method: "POST",
              body: JSON.stringify({
                command: `paperclipai agent login --name ${opts.name}`,
                clientName: "paperclipai cli",
                requestedAccess: "board",
                requestedCompanyId,
                challengeKind: "agent_key",
                agentName: opts.name,
                ...(opts.role ? { agentRole: opts.role } : {}),
              }),
            });
          } catch (err) {
            if (err instanceof PaperclipError && err.status === 400) {
              directAgentChallengeSupported = false;
            } else {
              throw err;
            }
          }

          if (!directAgentChallengeSupported || !challengeResponse) {
            const login = await loginBoardCli({
              apiBase: resolved.apiBase,
              requestedAccess: "board",
              requestedCompanyId,
              command: `paperclipai agent login --name ${opts.name}`,
              openBrowser: opts.browser,
            });
            const authedResolved = resolveBoardClient({
              ...opts,
              apiBase: resolved.apiBase,
              apiKey: login.token,
            });
            const connected = await connectHeadlessAgentWithClient(authedResolved, {
              name: opts.name,
              role: opts.role,
              ttl: opts.ttl,
              saveProfile: profileName,
            });
            if (resolved.json) {
              console.log(JSON.stringify(buildSafeAgentLoginJson(connected), null, 2));
              return;
            }
            console.log(
              pc.green(`Connected agent '${connected.agentName}' and saved profile '${connected.profile}' to ${connected.profilePath}`),
            );
            return;
          }

          const approvalUrl =
            challengeResponse.approvalUrl ?? `${resolved.apiBase}${challengeResponse.approvalPath}`;
          console.error(pc.bold("Agent authorization required"));
          console.error(`Open this URL in your browser to approve agent '${opts.name}':\n${approvalUrl}`);
          if (opts.browser !== false) {
            await openUrl(approvalUrl);
          }

          const expiresAtMs = Date.parse(challengeResponse.expiresAt);
          const pollMs = Math.max(500, challengeResponse.suggestedPollIntervalMs || 1000);
          while (Date.now() < expiresAtMs) {
            const status = await resolved.requestJson<{
              status: "pending" | "approved" | "cancelled" | "expired";
              agentApiToken?: string;
              agentId?: string;
              companyId?: string;
            }>(
              `/api${challengeResponse.pollPath}?token=${encodeURIComponent(challengeResponse.token)}`,
              { method: "GET" },
            );

            if (status.status === "approved") {
              const resolvedAgentToken = status.agentApiToken ?? challengeResponse.boardApiToken;
              if (resolvedAgentToken && status.agentId && status.companyId) {
                const profilePath = writeProfileRecord(profileName, {
                  agentId: status.agentId,
                  agentName: opts.name.trim(),
                  companyId: status.companyId,
                  apiBase: resolved.apiBase,
                  apiKey: resolvedAgentToken,
                  ...(opts.role ? { role: opts.role } : {}),
                });
                const out = {
                  ok: true,
                  profile: profileName,
                  profilePath,
                  agentId: status.agentId,
                  agentName: opts.name.trim(),
                  companyId: status.companyId,
                  apiBase: resolved.apiBase,
                };
                if (resolved.json) {
                  console.log(JSON.stringify(out, null, 2));
                } else {
                  console.log(
                    pc.green(`Approved agent '${opts.name}' and saved profile '${profileName}' to ${profilePath}`),
                  );
                }
                return;
              }

              if (!challengeResponse.boardApiToken) {
                throw new Error("Approved challenge did not yield an agent or board token.");
              }
              const authedResolved = resolveBoardClient({
                ...opts,
                apiBase: resolved.apiBase,
                apiKey: challengeResponse.boardApiToken,
              });
              const connected = await connectHeadlessAgentWithClient(authedResolved, {
                name: opts.name,
                role: opts.role,
                ttl: opts.ttl,
                saveProfile: profileName,
              });
              if (resolved.json) {
                console.log(JSON.stringify(buildSafeAgentLoginJson(connected), null, 2));
              } else {
                console.log(
                  pc.green(`Approved agent '${connected.agentName}' and saved profile '${connected.profile}' to ${connected.profilePath}`),
                );
              }
              return;
            }

            if (status.status === "cancelled") {
              throw new Error("Agent login challenge was cancelled.");
            }
            if (status.status === "expired") {
              throw new Error("Agent login challenge expired before approval.");
            }

            await sleep(pollMs);
          }

          throw new Error("Agent login challenge expired before approval.");
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
    { includeCompany: true },
  );
}
