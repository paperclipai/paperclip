import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { AiBillingPolicy } from "@paperclipai/shared";
import { CompanyAiBillingPolicyCard } from "@/components/CompanyAiBillingPolicyCard";

function AiBillingPolicyStoryHost({
  initialPolicy,
  initialError = null,
}: {
  initialPolicy: AiBillingPolicy;
  initialError?: string | null;
}) {
  const [policy, setPolicy] = useState<AiBillingPolicy>(initialPolicy);

  return (
    <div className="mx-auto max-w-3xl">
      <CompanyAiBillingPolicyCard
        companyName="Acme Research"
        policy={policy}
        onChangePolicy={(next) => setPolicy(next)}
        error={initialError}
      />
    </div>
  );
}

const meta = {
  id: "feature-ai-billing-policy",
  title: "Oversight and operation/Costs and budgets/AI billing policy",
  component: AiBillingPolicyStoryHost,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["budgets-costs/budgets", "budgets-costs/subscriptions"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Production CompanyAiBillingPolicyCard demonstrating Subscription-only lock, confirmation before relaxing to allow paid billing, and blocked API key / hosted credit error state. Local fixture state only; fail-closed server enforcement is verified by embedded-Postgres tests.",
    },
  },
} satisfies Meta<typeof AiBillingPolicyStoryHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SubscriptionOnly: Story = {
  args: {
    initialPolicy: "subscription_only",
  },
};

export const StandardBilling: Story = {
  args: {
    initialPolicy: "allow_paid",
  },
};

export const BlockedPaidAttempt: Story = {
  args: {
    initialPolicy: "subscription_only",
    initialError:
      "Blocked (ai_billing_policy_subscription_only): Cannot bind OpenAI API key or fall back to Cloud hosted credits while Subscription-only policy is active.",
  },
};
