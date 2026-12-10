# Agent groups

An agent group is a named set of agents in one company. A company owner or admin assigns a connection to a group once, and every agent of the group gets the connection. The group follows its membership: an agent that joins gets the group's connections, and an agent that leaves loses the access that the group gave it.

Manage groups on the board at **Agents → Agent groups** (`/agents/groups`). A connection's permissions page has **Assign to group**.

## Which account the agents use

A group does not add a new identity model. It applies the connection's own model to every agent of the group. For a GitHub connection this gives the two common setups:

| Connection | What the group's agents do |
| --- | --- |
| A dedicated account for an agent (`per_agent`) | They use the dedicated account for all their work, including routines. Pull requests open in that account's name. The group adds its agents to the account's share list and installs the connection for them. |
| A personal account for each person (`per_user`, `per_user_with_fallback`) | They use the account of the person who gives the instructions. Pull requests open in that person's name. The group makes the connection available to its agents. |
| A shared account (`shared`) | They use the connection's shared account. The group makes the connection available to its agents. |

[GitHub identity during agent execution](execution-github-identity.md) defines how one run selects its account. A dedicated account still overrides personal selection, so an agent in a group with a dedicated GitHub connection uses that account even when a person starts the work.

## What an assignment writes

An assignment is a row in `agent_group_connections`. Applying it writes the same records that a person writes by hand on the connection's permissions page:

- Every connection: an install for each agent (`tool_connection_installs`), through `putConnectionInstalls`. The token broker refuses an agent without an install. A connection that is installed for the whole company needs no agent install.
- Dedicated account: also a share row for each agent (`connection_grant_delegations` on the agent grant), through `replaceSharedAgents`. The account's own agent needs no share.

The resolvers for managed git, `gh`, and the connection's tools do not read groups. Access that an agent has always shows on the connection's permissions page.

`agent_group_connection_access` records each install row and share row that a group created. Each record points at its row and is deleted with it, so when a person removes that access on the permissions page, the record goes too. When an agent leaves a group, when a connection is removed from a group, or when a group is deleted, Paperclip removes only the recorded rows, and only when no other group of the agent still has the connection. Access that a person gave to one agent stays, also when the person gives it again after a group's access was removed.

Each request runs in one transaction. It locks the group row, then each affected connection (the same lock that `putConnectionInstalls` takes) and its dedicated grants (the same lock that `replaceSharedAgents` takes). It reads the current access only after it holds these locks, so two requests for the same connection cannot overwrite each other. A request changes access only for the agents in its scope: the members that it adds or removes, or the members of the group that it assigns, unassigns, or deletes. A change to one group never gives or takes access for an agent that only another group holds.

The route checks permissions inside that transaction, for exactly the agents whose access the request changes. If the check fails, nothing is written, including the membership change, the assignment, or the deletion.

## Access that is missing

Each connection of a group lists `missingAgentIds`: agents of the group that do not have access now. This happens when a person removes an agent on the connection's permissions page, or when a dedicated account is reconnected by another person, which clears its share list. Assign the connection again to give the access back. The request is idempotent.

A connection with a dedicated account must have its account connected before it can be assigned.

## Who can manage groups

- Every board member of the company can read groups.
- A company owner or admin, or an instance admin, can create, change, and delete groups and assign connections. These people can also share a dedicated account, so a group cannot give an account to an agent against its owner's rules.
- When an owner or admin gives or removes a connection, the change also needs the right to manage connections (`tools:manage_connections`) and the right to change the settings of each affected agent (`agents:configure`). The connection's permissions page uses the same checks.
- Any other active member who created a connection, or who has `tools:manage_connections`, can assign that connection to a group and remove it again. An owner or admin chose the group's agents, so this needs no right on each agent. The member cannot change the group or its members.
- Agents cannot manage groups.

## Choosing agents for a connection

When a person creates or edits an app connection, they choose which agents can use it:

- **Just agents I pick**, **Agent groups** or **Any agent** for a company owner, admin or instance admin.
- **Agent groups** only for every other member. The server refuses a member's request that adds or removes a single-agent or company-wide install (`PUT /api/tool-connections/:id/installs`, `POST /api/companies/:companyId/tools/apps/:id/finish`). A task that grants access to the agent that asked for it (`preserveExistingAccess`) still works.

A member can also not pick **A dedicated account for an agent**, because that account belongs to one chosen agent.

Saving a connection's permissions keeps the installs and profile bindings that a group gave, also when the saved list leaves those agents out. Remove group access on the group.

Each change writes an activity entry (`agent_group.*`). The connection's own audit events record the share list and install changes.

## Limits

- A group holds at most 200 agents.
- Only app connections (`connectionPurpose: "tool"`) can be assigned. AI connections and chat channels cannot.
- A terminated agent stays in the group's stored membership but is not listed and gets no access.

Tests: `server/src/__tests__/agent-groups-routes.test.ts`.
