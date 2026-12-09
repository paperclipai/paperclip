export const applicationNodeWorkflows = [
  ".github/workflows/pr-trusted.yml",
  ".github/workflows/release-verify.yml",
  ".github/workflows/docker.yml",
  ".github/workflows/docker-merge-group.yml",
  ".github/workflows/merge-queue-checks.yml",
  ".github/workflows/macos-runner-runtime.yml",
];

export function workflowJobBlocks(source) {
  const jobs = source.split(/^jobs:\s*\n/m)[1] ?? "";
  return [...jobs.matchAll(/^  ([\w-]+):\s*\n([\s\S]*?)(?=^  [\w-]+:\s*\n|(?![\s\S]))/gm)]
    .map(([, name, body]) => [name, body]);
}

const scalar = (source, key) => {
  const value = new RegExp(`^          ${key}:\\s*([^\\n]+)`, "m").exec(source)?.[1]
    .replace(/\s+#.*$/, "").trim();
  return value?.replace(/^(["'])(.*)\1$/, "$2");
};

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
    if (!/^jobs:\s*\n/m.test(source) || /^\s*(?:-\s*|[\w-]+:\s*|<<:\s*)[&*][A-Za-z_]/m.test(source)) {
      failures.push(`${file}: runtime policy requires block jobs and steps without YAML aliases`);
      continue;
    }
    let selections = 0;
    for (const [job, body] of workflowJobBlocks(source)) {
      let checkedOut = false;
      const steps = body.match(/^      - [\s\S]*?(?=^      - |(?![\s\S]))/gm);
      for (const step of steps ?? []) {
        const uses = /^(?:      - |        )uses:\s*["']?([^\s"']+)/m.exec(step)?.[1];
        if (uses?.startsWith("actions/checkout@")) checkedOut = true;
        if (!uses?.startsWith("actions/setup-node@")) continue;
        selections += 1;
        const inputs = /^(?:      - |        )with:[ \t]*\n([\s\S]*?)(?=^        [\w-]+:|(?![\s\S]))/m.exec(step)?.[1] ?? "";
        const version = scalar(inputs, "node-version"), pin = scalar(inputs, "node-version-file");
        const fields = [...step.matchAll(/^[ ]{10}["']?node-version(?:-file)?["']?:/gm)].length;
        if (fields !== Number(version !== undefined) + Number(pin !== undefined)) {
          failures.push(`${file}: ${job} has an ambiguous Node version setting`);
        }
        const toolchain = (file === ".github/workflows/release-verify.yml" && job === "runner_binaries")
          || (file === ".github/workflows/macos-runner-runtime.yml" && job === "build");
        if (toolchain) {
          if (version !== "24.21.0" || pin !== undefined) {
            failures.push(`${file}: ${job} must preserve its Node 24.21.0 artifact toolchain`);
          }
        } else if (pin !== ".nvmrc" || version !== undefined) {
          failures.push(`${file}: ${job} must use node-version-file: .nvmrc without an overriding version`);
        }
        if (!checkedOut) {
          failures.push(`${file}: ${job} must check out its source before selecting Node`);
        }
      }
    }
    if (selections !== [...source.matchAll(/actions\/setup-node@/g)].length) {
      failures.push(`${file}: unsupported setup-node syntax; use explicit block steps`);
    }
  }
  return failures;
}
