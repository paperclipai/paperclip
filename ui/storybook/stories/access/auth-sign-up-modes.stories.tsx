import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AuthSignUpMode } from "@paperclipai/shared";
import { AuthPage } from "@/pages/Auth";
import { queryKeys } from "@/lib/queryKeys";

function SignInPage({ mode }: { mode: AuthSignUpMode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  client.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "authenticated", authSignUpMode: mode });
  client.setQueryData(queryKeys.auth.session, null);
  return (
    <QueryClientProvider client={client}>
      <AuthPage />
    </QueryClientProvider>
  );
}

const meta: Meta<typeof SignInPage> = {
  id: "auth-sign-up-modes",
  title: "Getting started and access/Login, invitations, and access/Sign-up modes",
  component: SignInPage,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["access/login"],
      implementation: "production",
      boundary: "fixtures",
      notes: "Registration modes with cached health and session fixtures; no authentication requests are verified.",
    },
  },
};

export default meta;
type Story = StoryObj<typeof SignInPage>;

export const Open: Story = { args: { mode: "open" } };

export const InviteOnly: Story = { args: { mode: "invite" } };

export const Closed: Story = { args: { mode: "disabled" } };
