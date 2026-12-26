export const STARTER_MANIFEST = `apiVersion: awp.agenticworkflowprotocol.org/v1
kind: Workflow
metadata:
  name: release-notes
spec:
  version: 0.1.0
  description: Draft release notes and have a human approve them.
  owner:
    team: product
  classification: internal
  risk:
    level: low
  budget:
    maxCostUsd: 2.00
    maxSteps: 5
    maxDuration: 2h
  approval:
    approvers:
      - role: release-manager
  agents:
    - id: writer
      model:
        provider: example-provider
        name: example-model
      instructions: You write short and correct release notes.
  workflow:
    - id: draft
      agent: writer
      task: Write release notes for the changes since the last release.
      outputs:
        - name: notes
    - id: review
      type: approval
      dependsOn:
        - draft
      approval:
        message: Approve the release notes.
    - id: publish
      agent: writer
      dependsOn:
        - review
      task: "Publish these release notes: \${{ steps.draft.outputs.notes }}"
  permissions:
    default: deny
`;
