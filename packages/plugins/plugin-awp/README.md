# AWP Workflows Plugin

This plugin connects Paperclip to the [Agentic Workflow Protocol](https://agenticworkflowprotocol.org) (AWP).
AWP is an open, vendor-neutral YAML format for agentic workflows: steps, their order, the agent
for each step, human approvals, schemas for the data between steps, budgets and permissions.

The plugin does two things:

- **Import.** Paste an AWP `Workflow` manifest. The plugin validates it with the reference
  validator and creates a task tree: one parent task for the workflow and one child task for
  each step.
  If a step task cannot be created, the import stops and names the step. "Create the remaining
  tasks" continues the same import and does not create an existing task again.
- **Export.** Open a task that has subtasks. The plugin writes the subtasks, their blockers
  and their agents as an AWP manifest.

## How a workflow maps to Paperclip

| AWP | Paperclip |
| --- | --- |
| `Workflow` manifest | Parent task. The manifest is the task document `awp-manifest`. The digest of the manifest is the origin id. |
| Step | Child task. |
| `dependsOn` | Blocked-by relations between the child tasks. |
| Agent step (`agent`, `task`) | Task assigned to the Paperclip agent whose name or URL key matches the AWP agent id. The task is the task description. |
| `approval` and `input` step | Task assigned to the user who runs the import. |
| `tool`, `command` and `workflow` step | Task without assignee. See "Limits". For a tool step on an HTTP API (`spec.httpApis`), the task names the method and the URL of the request. |
| `outputs` (with optional `schema`) | The task description tells the agent to write each output as the task document `awp-output-<name>`. A schema is shown as JSON. |
| `when`, `forEach` | Text in the task description. |
| Workflow name and version | Billing code `awp:<name>@<version>`. |

The import accepts AWP `v1` and the alpha versions. It converts an alpha manifest to `v1` first.

## Limits

State these limits to users. The plugin shows them in the preview.

- **The plugin does not enforce AWP governance.** Budgets, tool permissions, policies, approval
  rules for tools, data policy, model policy and audit settings stay in the manifest document.
  Paperclip budgets, approvals and the tool gateway are configured separately.
- **Paperclip has no executor for steps without a model.** An AWP `tool` step is one tool call
  with fixed arguments and no model. A plugin cannot make such a call through the tool gateway
  today. The import creates the task without assignee and says so. If you assign it to an agent,
  a model takes part in the call, and the workflow no longer has the property that the manifest
  describes.
- **Schemas are not validated.** The task description contains the schema. Nothing checks the
  output document against it.
- **Expressions are not resolved.** `${{ steps.read.outputs.ticket }}` stays in the task text. The
  description tells the agent which task document holds the value.
- **Export is a starting point.** It writes agent steps and approval steps only. Budget,
  classification, risk level and permissions are defaults that you must review.

## Development

```bash
pnpm install
pnpm --filter @paperclipai/plugin-awp typecheck
pnpm --filter @paperclipai/plugin-awp test
pnpm --filter @paperclipai/plugin-awp build
```

## Install Into Paperclip

Use an absolute local path during development:

```bash
curl -X POST http://127.0.0.1:3100/api/plugins/install \
  -H "Content-Type: application/json" \
  -d '{"packageName":"/absolute/path/to/paperclip/packages/plugins/plugin-awp","isLocalPath":true}'
```

Then open the plugin page `AWP Workflows`, paste a manifest, select "Check and preview" and then
"Create tasks". The tab `AWP` on a task exports its subtasks.

## Example

`ticket-optimizer` from the AWP specification reads a ticket with a tool step, lets an agent
without tools improve the text, and writes the ticket with a second tool step. The agent output
must satisfy the schema `TicketUpdate`. The model never calls the ticket system.

```yaml
workflow:
  - id: read
    type: tool
    tool: { server: jira, name: getTicket }
    args: { id: "${{ inputs.ticket }}" }
    outputs:
      - name: ticket
  - id: optimize
    agent: optimizer
    dependsOn: [read]
    task: "Improve this ticket: ${{ steps.read.outputs.ticket }}"
    outputs:
      - name: update
        schema: { $ref: "#/spec/schemas/TicketUpdate" }
  - id: write
    type: tool
    dependsOn: [read, optimize]
    tool: { server: jira, name: writeTicket }
    args:
      id: "${{ inputs.ticket }}"
      fields: "${{ steps.optimize.outputs.update }}"
```

The import creates three tasks. `optimize` goes to the agent `optimizer`. `read` and `write` have
no assignee, because they must run without a model.
