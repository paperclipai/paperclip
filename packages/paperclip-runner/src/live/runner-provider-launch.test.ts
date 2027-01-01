import { describe, expect, it } from "vitest";
import { createRunnerProviderLaunch, preparedRunnerLaunchWorkingDirectory, runnerLaunchRequirementsDigest, runnerLaunchSettingsMatch, validatePreparedRunnerLaunch,
  runnerProviderLaunchRequirements, preparedLaunchPolicy, recoveredRunnerLaunchParams, type RunnerProviderLaunchEnvironment, type RunnerProviderLaunchRequirements } from "./runner-provider-launch.js";
import { createSecuredCodexThreadParams } from "../drivers/codex/codex-security-config.js";

const requirements: RunnerProviderLaunchRequirements = {
  schema: "paperclip.runner.launch-requirements.v1",
  identity: { runnerInstanceId: "runner", environmentLeaseId: "lease", runId: "run",
    normalizedSessionId: "session", turnId: "turn", itemId: "item" },
  provider: "codex", model: "selected-model", approvalPolicy: "on-request",
  instructions: "Follow the assigned instructions.", runtimeContext: null,
  readOnly: true, preparedConversation: false, includeCollaborationModeInstructions: false,
  settings: {},
};
const environment: RunnerProviderLaunchEnvironment = {
  options: { codexArgs: ["app-server"] }, root: "/execution/state", cwd: "/execution/workspace",
  codexHome: "/execution/home/.codex", providerNodeCommand: "/runtime/node",
  codexCommand: "/runtime/codex", opencodeProxyPath: "/runtime/opencode-proxy.cjs",
  acpxSidecarPath: "/runtime/acpx-sidecar.cjs",
};

describe("built-in provider launch preparation", () => {
  it.each(["openai_dot", "grok_bot", "claude_duet", "muse"] as const)("prepares a controller-only %s launch without a local model command", provider => {
    const controller = { ...requirements, provider, model: null, instructions: "", approvalPolicy: "never" as const };
    const launch = createRunnerProviderLaunch(controller, environment);
    expect(launch).toEqual({ kind: provider, model: null });
    const prepared = { configurationId: "external-test", requirementsDigest: runnerLaunchRequirementsDigest(controller), provider: launch };
    expect(() => validatePreparedRunnerLaunch(controller, prepared)).not.toThrow();
    expect(() => validatePreparedRunnerLaunch(controller, { ...prepared, provider: { ...launch, command: "unexpected" } })).toThrow();
  });

  it("compares effective ACPX defaults without changing the saved requirements", () => {
    const frozen = { ...requirements, provider: "acpx" as const, model: "gpt-5.4", settings: {} };
    expect(runnerLaunchSettingsMatch(frozen, { acpxAgent: "codex", acpxPermissionMode: "approve-all", acpxPermissionModePinned: true })).toBe(true);
    expect(runnerLaunchSettingsMatch(frozen, { acpxPermissionMode: "approve-reads" })).toBe(false);
    expect(runnerLaunchSettingsMatch(frozen, { acpxPermissionModePinned: false })).toBe(false);
    expect(frozen.settings).toEqual({});
  });

  it.each([
    { workMode: "ask", executionMode: "default", readOnly: false, collaborationMode: "default" },
    { workMode: "standard", executionMode: "default", readOnly: false, collaborationMode: "default" },
    { workMode: "planning", executionMode: "plan", readOnly: true, collaborationMode: "plan" },
  ] as const)("launches a $workMode Codex run in an external sandbox without a read-only Codex sandbox claim", (mode) => {
    const thread = createSecuredCodexThreadParams("/execution/workspace", mode.executionMode, true, false,
      { PAPERCLIP_RUNNER_EXTERNAL_SANDBOX: "1" });
    const selected = runnerProviderLaunchRequirements({ provider: "codex", externallySandboxed: true },
      requirements.identity, { model: requirements.model, ...thread }, null, "");
    expect(selected.readOnly).toBe(mode.readOnly);
    const launch = createRunnerProviderLaunch(selected, { ...environment,
      options: { ...environment.options, externallySandboxed: true } });
    expect(launch).toMatchObject({ externallySandboxed: true, collaborationMode: mode.collaborationMode });
    expect("readOnly" in launch).toBe(mode.readOnly);
  });

  it("preserves probe project-instruction suppression through a prepared launch", () => {
    const selected = runnerProviderLaunchRequirements({ provider: "codex", disableCodexProjectInstructions: true,
      disableCodexWebSearch: true }, requirements.identity,
      { model: requirements.model, permissions: "paperclip-runner-workspace-read-only" }, null, "");
    expect(selected.settings).toHaveProperty("disableCodexProjectInstructions", true);
    const ordinary = runnerProviderLaunchRequirements({ provider: "codex", disableCodexWebSearch: true },
      requirements.identity, { model: requirements.model, permissions: "paperclip-runner-workspace-read-only" }, null, "");
    expect(runnerLaunchRequirementsDigest(selected)).not.toBe(runnerLaunchRequirementsDigest(ordinary));
    const launch = createRunnerProviderLaunch(selected, { ...environment,
      options: { codexArgs: ["-c", "project_doc_max_bytes=8192", "app-server"], disableCodexProjectInstructions: false } });
    expect(launch.args).toEqual(["-c", "project_doc_max_bytes=8192", "-c", "project_doc_max_bytes=0",
      "-c", 'web_search="disabled"', "app-server"]);
    const prepared = { configurationId: "probe-policy", requirementsDigest: runnerLaunchRequirementsDigest(selected), provider: launch };
    expect(() => validatePreparedRunnerLaunch(selected, prepared)).not.toThrow();
    expect(() => validatePreparedRunnerLaunch(selected, { ...prepared,
      provider: { ...launch, args: ["-c", 'web_search="disabled"', "app-server"] } }))
      .toThrow("runner_prepared_launch_requirements_mismatch");
  });

  it.each([undefined, false])("keeps ordinary project instructions when suppression is %s", disableCodexProjectInstructions => {
    const selected = runnerProviderLaunchRequirements({ provider: "codex", disableCodexProjectInstructions },
      requirements.identity, { model: requirements.model }, null, "");
    expect(selected.settings).not.toHaveProperty("disableCodexProjectInstructions");
    expect(createRunnerProviderLaunch(selected, environment).args).toEqual(["app-server"]);
  });

  it("can suppress project instructions without disabling hosted search", () => {
    const selected = runnerProviderLaunchRequirements({ provider: "codex", disableCodexProjectInstructions: true },
      requirements.identity, { model: requirements.model }, null, "");
    const provider = createRunnerProviderLaunch(selected, environment);
    expect(provider.args).toEqual(["-c", "project_doc_max_bytes=0", "app-server"]);
    expect(() => validatePreparedRunnerLaunch(selected, { configurationId: "probe", provider,
      requirementsDigest: runnerLaunchRequirementsDigest(selected) })).not.toThrow();
  });

  it("rebuilds an ACPX launch's requirements from its kept policy, which the descriptor does not carry", () => {
    // A native ACPX run is a prepared conversation; its descriptor records neither that nor the collaboration flag.
    const original = runnerProviderLaunchRequirements({ provider: "acpx", acpxAgent: "claude" }, requirements.identity,
      { model: "claude-sonnet-5", conversationMode: "prepared", config: { include_collaboration_mode_instructions: false } },
      null, "Follow the assigned instructions.");
    expect(original).toMatchObject({ preparedConversation: true, includeCollaborationModeInstructions: false });
    const descriptor = createRunnerProviderLaunch(original, environment);
    expect(descriptor).not.toHaveProperty("conversationMode");
    expect(descriptor).not.toHaveProperty("includeCollaborationModeInstructions");
    const rebuild = (params: Record<string, unknown>) => runnerProviderLaunchRequirements(
      { provider: "acpx", acpxAgent: "claude" }, requirements.identity, params, null, "Follow the assigned instructions.");

    // A checkpoint saved before the policy was kept can only read the descriptor, which drifts the digest.
    expect(runnerLaunchRequirementsDigest(rebuild(recoveredRunnerLaunchParams(descriptor))))
      .not.toBe(runnerLaunchRequirementsDigest(original));
    const rebuilt = rebuild(recoveredRunnerLaunchParams(descriptor, preparedLaunchPolicy(original)));
    expect(rebuilt).toEqual(original);
    expect(() => validatePreparedRunnerLaunch(rebuilt, { configurationId: "kept",
      requirementsDigest: runnerLaunchRequirementsDigest(original), provider: descriptor })).not.toThrow();
  });

  it.each([
    { readOnly: true, approvalPolicy: "on-request" as const, preparedConversation: true, includeCollaborationModeInstructions: true },
    { readOnly: false, approvalPolicy: "never" as const, preparedConversation: false, includeCollaborationModeInstructions: false },
  ])("rebuilds a Codex launch's requirements from its descriptor alone (%o)", policy => {
    const original = { ...requirements, ...policy };
    const descriptor = createRunnerProviderLaunch(original, environment);
    const rebuilt = runnerProviderLaunchRequirements({ provider: "codex" }, requirements.identity,
      recoveredRunnerLaunchParams(descriptor), null, requirements.instructions);
    expect(runnerLaunchRequirementsDigest(rebuilt)).toBe(runnerLaunchRequirementsDigest(original));
  });

  it("names the harness state directory in an ACPX descriptor only when the environment sets one", () => {
    const selected = runnerProviderLaunchRequirements({ provider: "acpx", acpxAgent: "claude" },
      requirements.identity, { model: "claude-sonnet-5" }, null, "");
    const unset = createRunnerProviderLaunch(selected, environment);
    expect(unset).toMatchObject({ runtimeDirectory: "/execution/state/acpx" });
    expect(unset).not.toHaveProperty("harnessStateDirectory");
    const launch = createRunnerProviderLaunch(selected, { ...environment,
      options: { ...environment.options, harnessStateDirectory: "/durable/harness-state" } });
    expect(launch).toMatchObject({ runtimeDirectory: "/execution/state/acpx", harnessStateDirectory: "/durable/harness-state" });
    const prepared = { configurationId: "state", requirementsDigest: runnerLaunchRequirementsDigest(selected), provider: launch };
    expect(() => validatePreparedRunnerLaunch(selected, prepared)).not.toThrow();
  });

  it.each([true, false])("binds Grok search policy %s into the prepared descriptor", disabled => {
    const selected = runnerProviderLaunchRequirements({ provider: "acpx", acpxAgent: "grok", grokDisableWebSearch: disabled },
      requirements.identity, { model: "grok-4.7" }, null, "");
    const launch = createRunnerProviderLaunch(selected, environment);
    expect(launch).toHaveProperty("grokDisableWebSearch", disabled);
    const prepared = { configurationId: "grok-policy", requirementsDigest: runnerLaunchRequirementsDigest(selected), provider: launch };
    expect(() => validatePreparedRunnerLaunch(selected, prepared)).not.toThrow();
    expect(() => validatePreparedRunnerLaunch(selected, { ...prepared, provider: { ...launch, grokDisableWebSearch: !disabled } }))
      .toThrow("runner_prepared_launch_requirements_mismatch");
  });

  it("binds disabled hosted search to the prepared launch and overrides execution-host arguments", () => {
    const disabled = runnerProviderLaunchRequirements({ provider: "codex", disableCodexWebSearch: true },
      requirements.identity, { model: requirements.model }, null, "");
    expect(disabled.settings).toHaveProperty("disableCodexWebSearch", true);
    expect(runnerLaunchRequirementsDigest(disabled)).not.toBe(runnerLaunchRequirementsDigest({ ...disabled, settings: {} }));
    const launch = createRunnerProviderLaunch(disabled, { ...environment,
      options: { codexArgs: ["-c", 'web_search="live"', "app-server"] } });
    expect(launch.args).toEqual(["-c", 'web_search="live"', "-c", 'web_search="disabled"', "app-server"]);
    const prepared = { configurationId: "search-policy", requirementsDigest: runnerLaunchRequirementsDigest(disabled), provider: launch };
    expect(() => validatePreparedRunnerLaunch(disabled, prepared)).not.toThrow();
    expect(() => validatePreparedRunnerLaunch(disabled, { ...prepared,
      provider: { ...launch, args: ["app-server"] } })).toThrow("runner_prepared_launch_requirements_mismatch");
    for (const leading of ["--", "--search", "--search=true"]) {
      expect(() => createRunnerProviderLaunch(disabled, { ...environment,
        options: { codexArgs: [leading, "app-server"] } })).toThrow("runner_codex_web_search_policy_override");
      expect(() => validatePreparedRunnerLaunch(disabled, { ...prepared,
        provider: { ...launch, args: [leading, ...launch.args as string[]] } })).toThrow("runner_prepared_launch_requirements_mismatch");
    }
    expect(() => validatePreparedRunnerLaunch(disabled, { ...prepared,
      provider: { ...launch, args: ["--", ...launch.args as string[]] } })).toThrow("runner_prepared_launch_requirements_mismatch");
    for (const tail of [["-c", 'web_search="live"'], ['-cweb_search="live"'], ["--search"], ['--config=web_search="live"'], ["--"]]) {
      expect(() => createRunnerProviderLaunch(disabled, { ...environment,
        options: { codexArgs: ["app-server", ...tail] } })).toThrow("runner_codex_web_search_policy_override");
      expect(() => validatePreparedRunnerLaunch(disabled, { ...prepared,
        provider: { ...launch, args: [...launch.args as string[], ...tail] } })).toThrow("runner_prepared_launch_requirements_mismatch");
    }

  });

  it.each([undefined, false])("preserves default hosted search when disable is %s", disableCodexWebSearch => {
    const request = runnerProviderLaunchRequirements({ provider: "codex", disableCodexWebSearch },
      requirements.identity, { model: requirements.model }, null, "");
    const launch = createRunnerProviderLaunch(request, environment);
    expect(launch.args).toEqual(["app-server"]);
  });

  it("keeps Core's selection and policy when the execution environment changes", () => {
    const before = structuredClone(requirements);
    const local = createRunnerProviderLaunch(requirements, environment);
    const remote = createRunnerProviderLaunch(requirements, { ...environment,
      cwd: "/guest/project", codexCommand: "/guest/bin/codex" });
    expect(local).toMatchObject({ model: "selected-model", approvalPolicy: "on-request",
      readOnly: true, collaborationMode: "plan", instructions: requirements.instructions });
    expect(remote).toEqual({ ...local, cwd: "/guest/project", command: "/guest/bin/codex" });
    expect(requirements).toEqual(before);
  });

  it("preserves exact Copilot requirements and launch descriptors when Codex search disabling is absent or false", () => {
    const selected = { provider: "acpx" as const, acpxAgent: "copilot" as const, acpxPermissionMode: "deny-all" as const };
    const params = { model: "gpt-5.6-luna", approvalPolicy: "never", permissions: "paperclip-runner-workspace-read-only" };
    const baseline = runnerProviderLaunchRequirements(selected, requirements.identity, params, null, "Copilot policy");
    const scopedProbe = runnerProviderLaunchRequirements({ ...selected, disableCodexWebSearch: false },
      requirements.identity, params, null, "Copilot policy");
    expect(scopedProbe).toEqual(baseline);
    expect(runnerLaunchRequirementsDigest(scopedProbe)).toBe(runnerLaunchRequirementsDigest(baseline));
    expect(createRunnerProviderLaunch(scopedProbe, environment)).toEqual(createRunnerProviderLaunch(baseline, environment));
  });

  it("preserves the ACPX profile, run identity, and permission policy", () => {
    const launch = createRunnerProviderLaunch({ ...requirements, provider: "acpx",
      model: "claude-selected", settings: { acpxAgent: "claude", acpxPermissionMode: "deny-all" } }, environment);
    expect(launch).toMatchObject({ kind: "acpx", agent: "claude", model: "claude-selected",
      sidecarCommand: "/runtime/node", sidecarArgs: ["/runtime/acpx-sidecar.cjs"],
      runId: "run", normalizedSessionId: "session", permissionMode: "deny-all",
      permissionModePinned: true, providerPolicy: { readOnly: true },
      instructions: requirements.instructions });
    expect(launch.commandDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("keeps the OpenCode facade shape and prepared conversation mode", () => {
    expect(createRunnerProviderLaunch({ ...requirements, provider: "opencode", preparedConversation: true }, environment))
      .toMatchObject({ kind: "opencode", driver: "opencode_server", command: "/runtime/node",
        args: ["/runtime/opencode-proxy.cjs"], conversationMode: "prepared", collaborationMode: "plan" });
    expect(createRunnerProviderLaunch({ ...requirements, provider: "opencode" }, environment))
      .not.toHaveProperty("readOnly");
  });

  it("uses the existing permission builder when the environment supplies no argument override", () => {
    const launch = createRunnerProviderLaunch(requirements, { ...environment,
      options: { environment: { HOME: "/execution/home" } } });
    expect(launch.args).toEqual(expect.arrayContaining(["app-server"]));
    expect(JSON.stringify(launch.args)).toContain("paperclip-runner-workspace-read-only");
  });

  it("rejects missing managed profiles before provider launch", () => {
    expect(() => createRunnerProviderLaunch({ ...requirements, provider: "claude_managed" }, environment))
      .toThrow("requires a qualified managed profile");
    expect(() => createRunnerProviderLaunch({ ...requirements, provider: "aws_agentcore" }, environment))
      .toThrow("requires a qualified AgentCore profile");
  });

  it.each(["codex", "opencode", "acpx"] as const)("accepts only a normalized absolute %s prepared cwd", provider => {
    const selected = provider === "acpx"
      ? { ...requirements, provider, model: "claude-selected", settings: { acpxAgent: "claude" as const } }
      : { ...requirements, provider };
    const prepared = (cwd: unknown) => ({ configurationId: "prepared", requirementsDigest: runnerLaunchRequirementsDigest(selected),
      provider: { ...createRunnerProviderLaunch(selected, environment), cwd } });
    for (const cwd of ["/home/agent", "/projects/repository/worktrees/workspace"]) {
      expect(() => validatePreparedRunnerLaunch(selected, prepared(cwd))).not.toThrow();
      expect(preparedRunnerLaunchWorkingDirectory(prepared(cwd))).toBe(cwd);
    }
    for (const cwd of [undefined, "", "home/agent", "/", "/home/agent/../root", "/home/\0agent"]) {
      expect(() => validatePreparedRunnerLaunch(selected, prepared(cwd)))
        .toThrow("runner_prepared_launch_working_directory_invalid");
    }
  });

  it("collapses per-session remote skill roots under context/skills so non-external-sandbox remote Codex launches stay within arg bounds", () => {
    const runnerFilesystemRoot = "/home/runner/.paperclip/sessions/019f6b9d-e844-4900-a154-b5cdc5da7489/filesystem";
    const digest = "a".repeat(64);
    const runtimeContext = {
      schema: "paperclip.runtime-context.v1",
      aggregateDigest: digest,
      instructions: {
        entryPath: "AGENTS.md",
        bundle: {
          schema: "paperclip.runtime-asset.v1",
          rootPath: `${runnerFilesystemRoot}/context/instructions`,
          digest,
          fileCount: 1,
          totalBytes: 12,
        },
        workingCopy: null,
      },
      skills: Array.from({ length: 40 }, (_, index) => ({
        key: `skill-${index}`,
        runtimeName: `skill-${index}`,
        versionId: null,
        bundle: {
          schema: "paperclip.runtime-asset.v1",
          rootPath: `${runnerFilesystemRoot}/context/skills/${index}-${String(index).padStart(12, "b")}`,
          digest,
          fileCount: 1,
          totalBytes: 12,
        },
      })),
      mcp: { bindingId: "mcp-1", servers: [] },
    } as unknown as NonNullable<RunnerProviderLaunchRequirements["runtimeContext"]>;

    const launch = createRunnerProviderLaunch(
      { ...requirements, readOnly: false, runtimeContext },
      {
        ...environment,
        options: {
          environment: { HOME: "/home/runner", PATH: "/usr/bin" },
          runnerFilesystemRoot,
        },
      },
    );
    const args = launch.args as string[];
    const workspaceFs = args.find((arg) => arg.startsWith("permissions.paperclip-runner-workspace-only.filesystem="))!;
    expect(workspaceFs).toContain(`"${runnerFilesystemRoot}/context/skills"="read"`);
    expect(workspaceFs).not.toContain(`${runnerFilesystemRoot}/context/skills/0-`);
    expect(Math.max(...args.map((arg) => arg.length))).toBeLessThanOrEqual(4096);
  });

  it("preserves individual local skill bundle roots outside a per-session context/skills directory", () => {
    const digest = "c".repeat(64);
    const skillRoot = `/Users/example/.paperclip/instances/default/runtime-context-assets/bundles/${digest}`;
    const runtimeContext = {
      schema: "paperclip.runtime-context.v1",
      aggregateDigest: digest,
      instructions: {
        entryPath: "AGENTS.md",
        bundle: {
          schema: "paperclip.runtime-asset.v1",
          rootPath: `/Users/example/.paperclip/instances/default/runtime-context-assets/bundles/${"d".repeat(64)}`,
          digest,
          fileCount: 1,
          totalBytes: 12,
        },
        workingCopy: null,
      },
      skills: [
        {
          key: "local-skill",
          runtimeName: "local-skill",
          versionId: null,
          bundle: {
            schema: "paperclip.runtime-asset.v1",
            rootPath: skillRoot,
            digest,
            fileCount: 1,
            totalBytes: 12,
          },
        },
      ],
      mcp: { bindingId: "mcp-1", servers: [] },
    } as unknown as NonNullable<RunnerProviderLaunchRequirements["runtimeContext"]>;

    const launch = createRunnerProviderLaunch(
      { ...requirements, readOnly: false, runtimeContext },
      {
        ...environment,
        options: {
          environment: { HOME: "/Users/example", PATH: "/usr/bin" },
        },
      },
    );
    const args = launch.args as string[];
    const workspaceFs = args.find((arg) => arg.startsWith("permissions.paperclip-runner-workspace-only.filesystem="))!;
    expect(workspaceFs).toContain(`"${skillRoot}"="read"`);
    expect(workspaceFs).not.toContain('"/Users/example/.paperclip/instances/default/runtime-context-assets/bundles"="read"');
  });
});
