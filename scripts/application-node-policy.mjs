import YAML from "yaml";

export const applicationNodeWorkflows = [
  ".github/workflows/pr-trusted.yml",
  ".github/workflows/release-verify.yml",
  ".github/workflows/docker.yml",
  ".github/workflows/docker-merge-group.yml",
  ".github/workflows/merge-queue-checks.yml",
  ".github/workflows/macos-runner-runtime.yml",
];

export function applicationNodePolicy({ version, dockerfile, workflows }) {
  const failures = [];
  if (!/^24\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version) || Number(version.split(".")[1]) < 11) {
    failures.push(".nvmrc must pin an exact supported Node 24 patch");
  }
  const base = /^FROM (node:\S+) AS base$/m.exec(dockerfile)?.[1];
  if (!base?.startsWith(`node:${version}-trixie-slim@sha256:`) || !/@sha256:[a-f0-9]{64}$/.test(base)) {
    failures.push("Dockerfile application base must match .nvmrc and pin its multi-platform digest");
  }
  for (const [file, source] of Object.entries(workflows)) {
    let workflow;
    try { workflow = YAML.parse(source); }
    catch { failures.push(`${file}: invalid workflow YAML`); continue; }
    for (const [job, spec] of Object.entries(workflow?.jobs ?? {})) {
      for (const [index, step] of (spec.steps ?? []).entries()) {
        if (!step.uses?.startsWith("actions/setup-node@")) continue;
        const toolchain = (file === ".github/workflows/release-verify.yml" && job === "runner_binaries")
          || (file === ".github/workflows/macos-runner-runtime.yml" && job === "build");
        if (toolchain) {
          if (step.with?.["node-version"] !== "24.21.0" || step.with?.["node-version-file"] !== undefined) {
            failures.push(`${file}: ${job} must preserve its Node 24.21.0 artifact toolchain`);
          }
        } else if (step.with?.["node-version-file"] !== ".nvmrc" || step.with?.["node-version"] !== undefined) {
          failures.push(`${file}: ${job} must use node-version-file: .nvmrc without an overriding version`);
        }
        if (!spec.steps.slice(0, index).some(previous => previous.uses?.startsWith("actions/checkout@"))) {
          failures.push(`${file}: ${job} must check out its source before selecting Node`);
        }
      }
    }
  }
  return failures;
}
