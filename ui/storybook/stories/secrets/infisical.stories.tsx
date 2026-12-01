import { useEffect, useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { useQueryClient } from "@tanstack/react-query";
import type {
  CompanySecret,
  CompanySecretProviderConfig,
  RemoteSecretImportPreviewResult,
  SecretProviderDescriptor,
} from "@paperclipai/shared";
import { Secrets } from "@/pages/Secrets";
import { ImportFromVaultDialog } from "@/pages/secrets/ImportFromVaultDialog";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { storybookSecretProviderConfigs, storybookSecrets } from "../../fixtures/paperclipData";

// Invented fixture data only: no real Infisical project, key, or value.
const COMPANY_ID = "company-storybook";
const PROJECT = "proj-fixture";

function providers(configured: boolean): SecretProviderDescriptor[] {
  return [
    { id: "local_encrypted", label: "Local encrypted", requiresExternalRef: false, configured: true },
    { id: "aws_secrets_manager", label: "AWS Secrets Manager", requiresExternalRef: false, configured: false },
    {
      id: "infisical",
      label: "Infisical",
      requiresExternalRef: true,
      supportsManagedValues: false,
      supportsExternalReferences: true,
      supportsExternalValueWrites: false,
      configured,
    },
  ];
}

const infisicalVault: CompanySecretProviderConfig = {
  ...storybookSecretProviderConfigs[0]!,
  id: "provider-config-infisical",
  provider: "infisical",
  displayName: "Infisical prod",
  status: "ready",
  isDefault: false,
  config: { environment: "prod" },
  healthStatus: "ready",
  healthMessage: `Reading from Infisical project ${PROJECT}, environment prod.`,
};

const linkedSecret: CompanySecret = {
  ...storybookSecrets[0]!,
  id: "secret-mercury",
  key: "mercury_api_token",
  name: "MERCURY_API_TOKEN",
  description: "Finance source reads Mercury with this.",
  provider: "infisical",
  managedMode: "external_reference",
  providerConfigId: infisicalVault.id,
  externalRef: `infisical://${PROJECT}/prod/finance/MERCURY_API_TOKEN`,
  referenceCount: 1,
};

const keys: Array<[string, string]> = [
  ["/", "ANTHROPIC_API_KEY"],
  ["/", "OPENAI_API_KEY"],
  ["/billing", "STRIPE_SECRET_KEY"],
  ["/billing", "STRIPE_WEBHOOK_SECRET"],
  ["/finance", "MERCURY_API_TOKEN"],
  ["/finance", "QUICKBOOKS_CLIENT_ID"],
  ["/ops", "LINEAR_API_KEY"],
  ["/ops", "SLACK_BOT_TOKEN"],
];

function previewResult(query: string): RemoteSecretImportPreviewResult {
  const needle = query.trim().toLowerCase();
  return {
    providerConfigId: infisicalVault.id,
    provider: "infisical",
    nextToken: null,
    candidates: keys
      .map(([path, key]) => ({ path, key, display: `${path === "/" ? "" : path}/${key}` }))
      .filter((entry) => !needle || entry.display.toLowerCase().includes(needle))
      .map(({ path, key, display }) => {
        const externalRef = `infisical://${PROJECT}/prod${path === "/" ? "" : path}/${key}`;
        const already = externalRef === linkedSecret.externalRef;
        return {
          externalRef,
          remoteName: key,
          name: key,
          key: key.toLowerCase(),
          providerVersionRef: null,
          providerMetadata: { projectId: PROJECT, environment: "prod", secretPath: path, displayPath: display },
          status: already ? "duplicate" : "ready",
          importable: !already,
          conflicts: already
            ? [{ type: "exact_reference", existingSecretId: linkedSecret.id, message: "Already linked in Paperclip." }]
            : [],
        };
      }) as RemoteSecretImportPreviewResult["candidates"],
  };
}

/** Answers the remote-import preview with names-only fixture keys; other calls pass through. */
function usePreviewFetchFixture() {
  useState(() => {
    if (typeof window === "undefined") return null;
    const original = window.fetch;
    const patched = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.href);
      if (url.pathname.endsWith("/secrets/remote-import/preview") && init?.method?.toUpperCase() === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { query?: string };
        return Response.json(previewResult(body.query ?? ""));
      }
      return original(input, init);
    };
    window.fetch = patched as typeof window.fetch;
    return null;
  });
}

function Fixtures({ configured, children }: { configured: boolean; children: ReactNode }) {
  const queryClient = useQueryClient();
  queryClient.setQueryData(queryKeys.secrets.list(COMPANY_ID), [linkedSecret, ...storybookSecrets]);
  queryClient.setQueryData(queryKeys.secrets.providers(COMPANY_ID), providers(configured));
  queryClient.setQueryData(queryKeys.secrets.providerConfigs(COMPANY_ID), [
    storybookSecretProviderConfigs[0]!,
    infisicalVault,
  ]);
  queryClient.setQueryData(queryKeys.secrets.userDefinitions(COMPANY_ID), []);
  queryClient.setQueryData(queryKeys.secrets.myUserSecrets(COMPANY_ID), []);
  queryClient.setQueryData(queryKeys.secrets.proposals(COMPANY_ID), []);
  usePreviewFetchFixture();
  const { selectedCompanyId, setSelectedCompanyId } = useCompany();
  useEffect(() => {
    if (selectedCompanyId !== COMPANY_ID) setSelectedCompanyId(COMPANY_ID);
  }, [selectedCompanyId, setSelectedCompanyId]);
  if (selectedCompanyId !== COMPANY_ID) return null;
  return <>{children}</>;
}

if (typeof window !== "undefined") {
  window.localStorage.setItem("paperclip.selectedCompanyId", COMPANY_ID);
}

const meta: Meta = {
  id: "product-secrets-infisical",
  title: "Apps, channels, and extensions/Secrets and proposals/Product/Infisical",
  parameters: {
    layout: "fullscreen",
    a11y: { test: "off" },
    paperclip: {
      capabilities: ["secrets/company-secrets", "secrets/vault-import"],
      implementation: "production",
      boundary: "fixtures",
      notes:
        "The shipped Secrets page and link dialog with an Infisical vault on fixture data: setup steps when the server has no INFISICAL_* config, the names-only key list, and a linked secret's origin line. Nothing calls Infisical; auth, reads, caching and redaction are covered by server tests.",
    },
  },
};

export default meta;

type Story = StoryObj;

export const SetupNeeded: Story = {
  render: () => (
    <Fixtures configured={false}>
      <div className="h-screen w-full bg-background p-6">
        <Secrets />
      </div>
    </Fixtures>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("tab", { name: "Vaults" }));
    await expect(await canvas.findByTestId("infisical-setup-steps")).toBeVisible();
  },
};

export const LinkFromInfisical: Story = {
  render: () => (
    <Fixtures configured>
      <div className="h-screen w-full bg-background p-6">
        <ImportFromVaultDialog
          open
          onOpenChange={() => undefined}
          companyId={COMPANY_ID}
          providerConfigs={[infisicalVault]}
          existingSecrets={[linkedSecret]}
          initialProviderConfigId={infisicalVault.id}
        />
      </div>
    </Fixtures>
  ),
  play: async () => {
    const body = within(document.body);
    await expect(await body.findByText("Link from Infisical")).toBeVisible();
    await expect(await body.findByText("STRIPE_SECRET_KEY")).toBeVisible();
  },
};

export const LinkedSecret: Story = {
  render: () => (
    <Fixtures configured>
      <div className="h-screen w-full bg-background p-6">
        <Secrets />
      </div>
    </Fixtures>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect((await canvas.findAllByText(/From Infisical · \/finance\/MERCURY_API_TOKEN/))[0]).toBeVisible();
  },
};
