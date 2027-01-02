import { useLayoutEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { expect, userEvent, within } from "storybook/test";
import {
  GITHUB_REPOSITORY_ADVISORY_ACTION,
  gitHubToolsetSelectionSchema,
  githubAdvisoryAccessSchema,
  type Agent,
  type GitHubAdvisoryAccess,
  type ToolCatalogEntry,
  type ToolCatalogRefreshResult,
  type ToolConnection,
} from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";
import { GitHubAdvisoryActionControls, GitHubAdvisoryActionReview } from "@/pages/apps/app-detail/GitHubAdvisoryAction";
import { GitHubToolsetsControl, gitHubToolsetsSummary } from "@/pages/apps/app-detail/GitHubToolsetsControl";
import { ActionsSection } from "@/pages/apps/app-detail/PermissionsPanel";
import { ReviewPanel } from "@/pages/apps/app-detail/ReviewPanel";
import { actionPermissionMutation } from "@/pages/apps/app-detail/action-permissions";
import { storybookAgents } from "../../fixtures/paperclipData";

const date = new Date("2026-12-30");
const connection: ToolConnection = {
  id: "github-toolsets-storybook",
  uid: "github-toolsets-storybook",
  companyId: "company-storybook",
  applicationId: "github-storybook",
  name: "Paperclip Support Bot",
  connectionKind: "managed",
  connectionPurpose: "tool",
  ownership: "customer",
  transport: "mcp_remote",
  authKind: "api_key",
  credentialSource: "paperclip_vault",
  credentialPolicy: "per_agent",
  status: "active",
  config: { sourceTemplateKey: "github", url: "https://api.githubcopilot.com/mcp/" },
  transportConfig: {},
  credentialSecretRefs: [],
  healthStatus: "ok",
  healthCheckedAt: date,
  lastError: null,
  enabled: true,
  createdByAgentId: null,
  createdByUserId: null,
  createdAt: date,
  updatedAt: date,
};

const plainSupport: Agent = {
  ...storybookAgents[0]!,
  id: "00000000-0000-4000-8000-000000000041",
  name: "Plain Support",
  status: "idle",
  permissions: { canCreateAgents: false, trustPreset: "low_trust_review" },
};
const baseAction: ToolCatalogEntry = {
  id: "github-pulls",
  companyId: connection.companyId,
  applicationId: connection.applicationId,
  connectionId: connection.id,
  entryKind: "tool",
  toolName: "list_pull_requests",
  title: "List pull requests",
  description: "Find pull requests in a repository.",
  inputSchema: null,
  outputSchema: null,
  annotations: null,
  riskLevel: "read",
  isReadOnly: true,
  isWrite: false,
  isDestructive: false,
  status: "active",
  addedAt: date,
  version: null,
  schemaHash: null,
  firstSeenAt: date,
  lastSeenAt: date,
  reviewedAt: date,
  reviewedByAgentId: null,
  reviewedByUserId: null,
  createdAt: date,
  updatedAt: date,
};
const advisory: ToolCatalogEntry = {
  ...baseAction,
  id: "github-repository-advisories",
  toolName: GITHUB_REPOSITORY_ADVISORY_ACTION,
  title: "List repository security advisories",
  description: "Read advisories in a repository.",
  inputSchema: {
    type: "object", required: ["owner", "repo"],
    properties: { owner: { type: "string" }, repo: { type: "string" } },
  },
  status: "quarantined",
  reviewedAt: null,
};

function installFixtures() {
  const original = window.fetch;
  const prefix = `/api/tool-connections/${connection.id}`;
  let catalog = [baseAction];
  let grant: GitHubAdvisoryAccess | null = null;
  const fixture: typeof fetch = async (input, init) => {
    const request = new Request(input instanceof Request ? input : new URL(input, window.location.href), init);
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname.endsWith("/tools/action-requests")) return Response.json({ actionRequests: [] });
    if (!pathname.startsWith(`${prefix}/`)) return original.call(window, input, init);
    if (request.method === "PATCH" && pathname === `${prefix}/github-toolsets`) {
      const selection = gitHubToolsetSelectionSchema.parse(await request.json());
      const showAdvisory = selection.mode === "all" || selection.additionalToolsets.includes("security_advisories");
      catalog = showAdvisory ? [baseAction, catalog.find((entry) => entry.id === advisory.id) ?? advisory] : [baseAction];
      return Response.json({
        connection: { ...connection, config: { ...connection.config, githubToolsets: selection } },
        catalog,
        discoveredCount: catalog.length,
        quarantinedCount: catalog.filter((entry) => entry.status === "quarantined").length,
      } satisfies ToolCatalogRefreshResult);
    }
    if (request.method === "GET" && pathname === `${prefix}/catalog`) return Response.json({ catalog });
    if (pathname === `${prefix}/catalog/${advisory.id}/github-advisory-access`) {
      if (request.method === "PUT") {
        const selected = githubAdvisoryAccessSchema.parse(await request.json());
        grant = selected.mode === "off" ? null : selected;
        catalog = catalog.map((entry) => entry.id === advisory.id ? { ...entry, status: "active", reviewedAt: date } : entry);
      }
      return Response.json({ grant });
    }
    if (request.method === "GET" && pathname === `${prefix}/test-agents`) {
      return Response.json({ agents: [{ ...plainSupport, orgDepth: 0 }] });
    }
    if (request.method === "GET" && pathname === `${prefix}/test-agents/${plainSupport.id}/access`) {
      return Response.json({ access: { tools: [{ toolName: advisory.toolName, decision: grant?.mode ?? "off" }] } });
    }
    if (request.method === "POST" && pathname === `${prefix}/test-calls`) {
      const { agentId, toolName, parameters } = await request.json();
      if (grant?.mode !== "allowed" || agentId !== grant.agentId || toolName !== advisory.toolName
        || `${parameters?.owner}/${parameters?.repo}` !== grant.repository) {
        return Response.json({ decision: "off", invocationId: "denied-advisory-fixture" });
      }
      return Response.json({
        decision: "allowed",
        invocationId: "scoped-advisory-fixture",
        result: { content: "One example advisory was returned.", data: { content: [{ type: "text", text: "One example advisory was returned." }] } },
      });
    }
    return Response.json({ error: "Unknown GitHub toolset fixture route" }, { status: 404 });
  };
  window.fetch = fixture;
  return () => { if (window.fetch === fixture) window.fetch = original; };
}

function ToolsetWorkflow({ client }: { client: QueryClient }) {
  const [current, setConnection] = useState(connection);
  const [tab, setTab] = useState<"permissions" | "review">("permissions");
  const [permissions, setPermissions] = useState({ enabled: new Set([baseAction.id]), askFirst: new Set<string>() });
  const { data } = useQuery({
    queryKey: queryKeys.tools.catalog(connection.id),
    queryFn: () => toolsApi.listCatalog(connection.id),
  });
  const entries = data?.catalog ?? [];
  const scoped = entries.find((entry) => entry.id === advisory.id);
  const controls = scoped ? (
    <GitHubAdvisoryActionControls entry={scoped} connectionId={connection.id} appName={connection.name} agents={[plainSupport]} />
  ) : undefined;
  const review = scoped ? <GitHubAdvisoryActionReview entry={scoped} controls={controls} /> : undefined;
  const toolsets = (
    <GitHubToolsetsControl connection={current} appName={connection.name} disabled={false}
      onSaved={(result) => {
        setConnection(result.connection);
        client.setQueryData(queryKeys.tools.catalog(connection.id), { catalog: result.catalog });
        if (result.quarantinedCount > 0) setTab("review");
      }}
    />
  );

  return (
    <main className="mx-auto max-w-3xl space-y-6 p-6">
      <h1 className="text-section font-semibold">{connection.name}</h1>
      <nav aria-label="Connection sections" className="flex gap-2">
        <Button aria-pressed={tab === "permissions"} variant={tab === "permissions" ? "secondary" : "ghost"} onClick={() => setTab("permissions")}>Permissions</Button>
        <Button aria-pressed={tab === "review"} variant={tab === "review" ? "secondary" : "ghost"} onClick={() => setTab("review")}>Review</Button>
      </nav>
      {tab === "review" ? (
        <ReviewPanel connectionId={connection.id} scopedAction={review} actionsToolbar={toolsets} />
      ) : (
        <ActionsSection
          connectionId={connection.id}
          appName={connection.name}
          readOnly={entries.filter((entry) => entry.status === "active")}
          canChange={[]}
          quarantined={[]}
          enabledIds={permissions.enabled}
          askFirstIds={permissions.askFirst}
          disabled={false}
          refreshPending={false}
          canConfigure
          actionsToolbar={toolsets}
          actionsSummary={`Toolsets ${gitHubToolsetsSummary(current.config)}`}
          scopedAction={scoped ? { entryId: scoped.id, content: controls } : undefined}
          scopedActionReview={scoped?.status === "quarantined" ? review : undefined}
          onSetPermission={(ids, mode) => setPermissions(({ enabled, askFirst }) => actionPermissionMutation(ids, mode, enabled, askFirst))}
          onReviewQuarantined={() => undefined}
          onRefreshActions={() => void client.invalidateQueries({ queryKey: queryKeys.tools.catalog(connection.id) })}
        />
      )}
    </main>
  );
}

function GitHubToolsetsStory() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const restore = installFixtures();
    setReady(true);
    return () => { restore(); client.clear(); };
  }, [client]);
  return ready ? <QueryClientProvider client={client}><ToolsetWorkflow client={client} /></QueryClientProvider> : null;
}

const meta = {
  id: "apps-github-toolsets",
  title: "Apps, channels, and extensions/App access and action permissions/GitHub toolsets",
  component: GitHubToolsetsStory,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["app-permissions/catalog-change", "app-permissions/action-policy", "app-permissions/test-action"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Production toolset picker, action review and scoped grant controls with simulated discovery, persisted-action state and action-test endpoints. Navigation is a fixture shell.",
    },
  },
} satisfies Meta<typeof GitHubToolsetsStory>;

export default meta;
type Story = StoryObj<typeof meta>;

async function selectAdvisories(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  const page = within(canvasElement.ownerDocument.body);
  await userEvent.click(await canvas.findByRole("button", { name: "Manage toolsets" }));
  const dialog = within(page.getByRole("dialog"));
  await userEvent.click(dialog.getByRole("radio", { name: "Custom" }));
  await userEvent.click(dialog.getByRole("checkbox", { name: "Security advisories" }));
  return { canvas, page, dialog };
}

export const ExistingConnection: Story = {};
export const ChooseToolsets: Story = {
  play: async ({ canvasElement }) => {
    const { dialog } = await selectAdvisories(canvasElement);
    await expect(dialog.getByRole("button", { name: "Save and discover" })).toBeEnabled();
  },
};
export const GrantAdvisoryAccess: Story = {
  play: async ({ canvasElement }) => {
    const { canvas, page, dialog } = await selectAdvisories(canvasElement);
    await userEvent.click(dialog.getByRole("button", { name: "Save and discover" }));
    const row = within(await canvas.findByRole("article", { name: "List repository security advisories" }));
    await expect(await row.findByText("Off")).toBeVisible();
    await userEvent.click(row.getByRole("button", { name: "Configure access" }));
    const grantDialog = within(page.getByRole("dialog"));
    await userEvent.click(grantDialog.getByRole("radio", { name: "Allowed" }));
    await userEvent.click(grantDialog.getByRole("radio", { name: "Plain Support" }));
    await userEvent.type(grantDialog.getByRole("textbox", { name: "Repository" }), "paperclipai/paperclip");
    await userEvent.click(grantDialog.getByRole("button", { name: "Save access" }));
    await userEvent.click(await row.findByRole("button", { name: "Test as Plain Support" }));
    const testDialog = within(page.getByRole("dialog"));
    await userEvent.click(await testDialog.findByRole("button", { name: /^Run$/ }));
    await expect(await testDialog.findByText("One example advisory was returned.")).toBeVisible();
  },
};
