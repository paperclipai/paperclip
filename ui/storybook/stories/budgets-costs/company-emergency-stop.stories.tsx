import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { CompanyStopStatus } from "@paperclipai/shared";
import { CompanyEmergencyStopCard } from "@/components/CompanyEmergencyStopCard";

function EmergencyStopStoryHost({ initialStatus }: { initialStatus: CompanyStopStatus }) {
  const [status, setStatus] = useState<CompanyStopStatus>(initialStatus);

  return (
    <div className="mx-auto max-w-3xl">
      <CompanyEmergencyStopCard
        companyName="Acme Research"
        status={status}
        onEmergencyStop={(reason) => {
          setStatus({
            ...status,
            companyStatus: "paused",
            emergencyStopped: true,
            pauseReason: "emergency_stop",
            stopReason: reason,
            stoppedAt: new Date("2026-12-12T09:45:03Z"),
            admissionBlocked: true,
            queuedRuns: 0,
            scheduledRetryRuns: 0,
            activeRuns: 0,
            activeBrowserSessions: 0,
            activeControllerLeases: 0,
            liveProviderSandboxes: 0,
            terminationReceipts: Math.max(2, status.terminationReceipts),
            unconfirmedLeases: [],
            verifiedStopped: true,
            checkedAt: new Date("2026-12-12T09:45:04Z"),
          });
        }}
        onResume={() => {
          setStatus({
            ...status,
            companyStatus: "active",
            emergencyStopped: false,
            pauseReason: null,
            stopReason: null,
            stoppedAt: null,
            admissionBlocked: false,
            verifiedStopped: false,
            checkedAt: new Date("2026-12-12T09:50:00Z"),
          });
        }}
        onRefresh={() => {
          setStatus((prev) => ({ ...prev, checkedAt: new Date() }));
        }}
      />
    </div>
  );
}

const activeStatus: CompanyStopStatus = {
  companyId: "company-storybook",
  companyStatus: "active",
  emergencyStopped: false,
  pauseReason: null,
  stopReason: null,
  stoppedAt: null,
  admissionBlocked: false,
  queuedRuns: 3,
  scheduledRetryRuns: 1,
  activeRuns: 2,
  activeBrowserSessions: 1,
  activeControllerLeases: 2,
  liveProviderSandboxes: 2,
  terminationReceipts: 0,
  unconfirmedLeases: [],
  verifiedStopped: false,
  checkedAt: new Date("2026-12-12T09:40:00Z"),
};

const meta = {
  id: "feature-company-emergency-stop",
  title: "Oversight and operation/Costs and budgets/Company emergency stop",
  component: EmergencyStopStoryHost,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["budgets-costs/incidents", "budgets-costs/resolution"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Production CompanyEmergencyStopCard demonstrating active state, one-step confirmation, draining runs, verified-stopped proof, unconfirmed sandbox lease warning, and resume. Local fixture state only; server stop and lease teardown are verified by embedded-Postgres tests.",
    },
  },
} satisfies Meta<typeof EmergencyStopStoryHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ActiveCompany: Story = {
  args: {
    initialStatus: activeStatus,
  },
};

export const VerifiedStopped: Story = {
  args: {
    initialStatus: {
      ...activeStatus,
      companyStatus: "paused",
      emergencyStopped: true,
      pauseReason: "emergency_stop",
      stopReason: "Operator pilot cutover verification",
      stoppedAt: new Date("2026-12-12T09:42:18Z"),
      admissionBlocked: true,
      queuedRuns: 0,
      scheduledRetryRuns: 0,
      activeRuns: 0,
      activeBrowserSessions: 0,
      activeControllerLeases: 0,
      liveProviderSandboxes: 0,
      terminationReceipts: 2,
      unconfirmedLeases: [],
      verifiedStopped: true,
    },
  },
};

export const UnconfirmedSandboxLease: Story = {
  args: {
    initialStatus: {
      ...activeStatus,
      companyStatus: "paused",
      emergencyStopped: true,
      pauseReason: "emergency_stop",
      stopReason: "Operator pilot cutover verification",
      stoppedAt: new Date("2026-12-12T09:42:18Z"),
      admissionBlocked: true,
      queuedRuns: 0,
      scheduledRetryRuns: 0,
      activeRuns: 0,
      activeBrowserSessions: 0,
      activeControllerLeases: 0,
      liveProviderSandboxes: 1,
      terminationReceipts: 1,
      unconfirmedLeases: [
        {
          leaseId: "lease-unconfirmed-1",
          provider: "daytona",
          providerLeaseId: "env_9f2a4c",
          status: "pending_cleanup",
          cleanupStatus: "pending",
          failureReason: "company_emergency_stop",
        },
      ],
      verifiedStopped: false,
    },
  },
};
