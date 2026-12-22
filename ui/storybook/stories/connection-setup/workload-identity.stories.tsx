import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ConnectToolAppResult, WorkloadGrantSetupResult, WorkloadGrantStatus } from "@paperclipai/shared";
import { WorkloadGrantSetup, type WorkloadGrantClient } from "@/features/connections/WorkloadGrantSetup";

const LINK = "https://mcp.reports.example/mcp";
const ISSUER = "https://acme.paperclip.app/oidc/companies/company-1";

const status: WorkloadGrantStatus = {
  connectionId: "connection-1",
  issuer: ISSUER,
  jwksUri: `${ISSUER}/jwks.json`,
  discoveryUrl: `${ISSUER}/.well-known/openid-configuration`,
  issuerChanged: false,
  grantAdvertised: true,
  authorizationServerIssuer: "https://auth.reports.example",
  tokenEndpoint: "https://auth.reports.example/oauth/token",
  resource: LINK,
  agentSubjectPrefix: "agent:",
  connectionSubject: "connection:connection-1",
};

const NOT_TRUSTED = "The authorization server did not accept this workload identity. Check that it trusts the Paperclip issuer and allows this workload, then try again.";

function fakeClient(): WorkloadGrantClient {
  let attempts = 0;
  return {
    create: async () => ({ connectionId: status.connectionId, connection: {} as WorkloadGrantSetupResult["connection"], workloadGrant: status }),
    status: async () => status,
    test: async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      attempts += 1;
      if (attempts === 1) throw new Error(NOT_TRUSTED);
      return {} as ConnectToolAppResult;
    },
  };
}

const meta = {
  id: "apps-connections-workload-identity",
  title: "Apps, channels, and extensions/Connection setup/Apps/Connections/Workload identity",
  component: WorkloadGrantSetup,
  args: { companyId: "company-1", link: LINK, client: fakeClient(), onBack: () => undefined, onConnected: () => undefined },
  parameters: {
    layout: "padded",
    docs: { description: { component: "Workload identity sign-in (OAuth Workload Authorization Grant) for an organization connection, with in-memory responses. The first test fails as if the issuer were not registered; the second succeeds." } },
    paperclip: {
      "capabilities": [
        "connection-setup/credentials",
        "connection-setup/failure"
      ],
      "implementation": "production",
      "boundary": "fixtures"
    },
  },
  decorators: [(Story) => <div className="mx-auto max-w-xl"><Story /></div>],
} satisfies Meta<typeof WorkloadGrantSetup>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FindAuthorizationServer: Story = {};

export const RegisterIssuer: Story = { args: { initialStatus: status } };

export const IssuerNotTrustedYet: Story = { args: { initialStatus: status, initialError: NOT_TRUSTED } };

export const GrantNotListedYet: Story = { args: { initialStatus: { ...status, grantAdvertised: false } } };

export const AddressChanged: Story = { args: { initialStatus: { ...status, issuerChanged: true } } };

export const NarrowRegisterIssuer: Story = {
  args: { initialStatus: status },
  globals: { viewport: { value: "mobile", isRotated: false } },
};
