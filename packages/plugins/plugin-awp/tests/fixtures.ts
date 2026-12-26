import type { Agent } from "@paperclipai/shared";

export const TICKET_OPTIMIZER = `apiVersion: awp.agenticworkflowprotocol.org/v1
kind: Workflow
metadata:
  name: ticket-optimizer
spec:
  version: 0.1.0
  owner:
    team: service-desk
  classification: internal
  risk:
    level: medium
  inputs:
    - name: ticket
      type: string
      required: true
  budget:
    maxCostUsd: 0.50
    maxSteps: 5
    maxDuration: 10m
  mcpServers:
    - name: jira
      transport: streamable-http
      url: https://mcp.example.com/jira
  agents:
    - id: optimizer
      model:
        provider: example-provider
        name: example-model
      instructions: You improve the wording of a ticket.
  schemas:
    TicketUpdate:
      type: object
      required: [summary]
      additionalProperties: false
      properties:
        summary: { type: string, maxLength: 255 }
  workflow:
    - id: read
      type: tool
      tool:
        server: jira
        name: getTicket
      args:
        id: "\${{ inputs.ticket }}"
      outputs:
        - name: ticket
    - id: optimize
      agent: optimizer
      dependsOn:
        - read
      task: "Improve this ticket: \${{ steps.read.outputs.ticket }}"
      outputs:
        - name: update
          schema:
            $ref: "#/spec/schemas/TicketUpdate"
    - id: write
      type: tool
      dependsOn:
        - read
        - optimize
      tool:
        server: jira
        name: writeTicket
      args:
        id: "\${{ inputs.ticket }}"
        fields: "\${{ steps.optimize.outputs.update }}"
  permissions:
    default: deny
    tools:
      jira.getTicket:
        allow: true
      jira.writeTicket:
        allow: true
`;

export function agent(input: Pick<Agent, "id" | "companyId" | "name" | "urlKey">): Agent {
  return {
    role: "general",
    title: null,
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "claude_local",
    adapterConfig: { model: "example-model" },
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...input,
  } as Agent;
}
