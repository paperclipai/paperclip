# Agent groups

An agent group is a named set of agents in one company. A company owner or admin assigns a connection to a group once, and every agent of the group gets the connection. The group follows its membership: an agent that joins gets the group's connections, and an agent that leaves loses the access that the group gave it.

Manage groups on the board at **Agents → Agent groups** (`/agents/groups`). A connection's permissions page has **Assign to group**.

## Which account the agents use

A group does not add a new identity model. It applies the connection's own model to every agent of the group. For a GitHub connection this gives the two common setups:

| Connection | What the group's agents do |
| --- | --- |
| A dedicated account for an agent (`per_agent`) | They use the dedicated account for all their work, including routines. Pull requests open in that account's name. The group adds its agents to the account's share list. |
| A personal account for each person (`per_user`, `per_user_with_fallback`) | They use the account of the person who gives the instructions. Pull requests open in that person's name. The group makes the connection available to its agents. |
| A shared account (`shared`) | They use the connection's shared account. The group makes the connection available to its agents. |

[GitHub identity during agent execution](execution-github-identity.md) defines how one run selects its account. A dedicated account still overrides personal selection, so an agent in a group with a dedicated GitHub connection uses that account even when a person starts the work.

## What an assignment writes

An assignment is a row in `agent_group_connections`. Applying it writes the same records that a person writes by hand on the connection's permissions page:

- Dedicated account: a share row for each agent (`connection_grant_delegations` on the agent grant), through `replaceSharedAgents`.
- Other connections: an install for each agent (`tool_connection_installs`), through `putConnectionInstalls`. A connection that is available to any agent needs no install.

The resolvers for managed git, `gh`, and the connection's tools do not read groups. Access that an agent has always shows on the connection's permissions page.

`agent_group_connection_access` records each agent that got access from a group. When an agent leaves a group, when a connection is removed from a group, or when a group is deleted, Paperclip removes only recorded access, and only when no other group of the agent still has the connection. Access that a person gave to one agent stays.

Each request changes access only for the agents that the request authorized: the members of the group that it changes, or the members that it adds or removes. A change to one group never gives or takes access for an agent that only another group holds.

## Access that is missing

Each connection of a group lists `missingAgentIds`: agents of the group that do not have access now. This happens when a person removes an agent on the connection's permissions page, or when a dedicated account is reconnected by another person, which clears its share list. Assign the connection again to give the access back. The request is idempotent.

A connection with a dedicated account must have its account connected before it can be assigned.

## Who can manage groups

- Every board member of the company can read groups.
- A company owner or admin, or an instance admin, can create, change, and delete groups and assign connections. These people can also share a dedicated account, so a group cannot give an account to an agent against its owner's rules.
- A change that gives or removes a connection also needs the right to manage connections (`tools:manage_connections`) and the right to change the settings of each affected agent (`agents:configure`). The connection's permissions page uses the same checks.
- Agents cannot manage groups.

Each change writes an activity entry (`agent_group.*`). The connection's own audit events record the share list and install changes.

## Limits

- A group holds at most 200 agents.
- Only app connections (`connectionPurpose: "tool"`) can be assigned. AI connections and chat channels cannot.
- A terminated agent stays in the group's stored membership but is not listed and gets no access.

Tests: `server/src/__tests__/agent-groups-routes.test.ts`.
