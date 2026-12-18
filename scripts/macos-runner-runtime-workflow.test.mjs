import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import test from "node:test";
import YAML from "yaml";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the macOS producer builds the pinned executable on its native target and tests the real server", () => {
  const workflow = YAML.parse(read(".github/workflows/macos-runner-runtime.yml"));
  assert.equal(workflow.jobs.build["runs-on"], "macos-15");
  assert.deepEqual(workflow.permissions, { contents: "read", actions: "read" });
  const steps = workflow.jobs.build.steps;
  assert.equal(steps.find(step => step.uses?.startsWith("actions/setup-node@")).with["node-version"], "24.21.0");
  assert.equal(workflow.jobs.build.outputs.reused, "${{ steps.cached.outputs.run_id != '' }}");
  assert.equal(workflow.jobs.verify_linux_controller.if, "needs.build.outputs.reused != 'true'");
  assert.equal(workflow.jobs.verify_linux_controller.steps.find(step => step.uses?.startsWith("actions/setup-node@")).with["node-version-file"], ".nvmrc");
  const resolveLock = steps.findIndex(
    step => step.run?.includes("pnpm install --frozen-lockfile --lockfile-only --offline --ignore-scripts")
      && step.run?.includes("pnpm install --resolution-only --ignore-scripts --no-frozen-lockfile"),
  );
  const hashInputs = steps.findIndex(step => step.id === "cached");
  const install = steps.findIndex(step => step.run === "pnpm install --frozen-lockfile");
  assert.ok(resolveLock >= 0 && resolveLock < hashInputs && hashInputs < install);
  assert.equal(steps[resolveLock].if, undefined);
  assert.ok(steps.some(step => step.run?.includes("build:binary")));
  assert.ok(steps.some(step => step.run?.includes("qualify-opencode-runtime.test.mjs") && step.env?.PAPERCLIP_OPENCODE_QUALIFY === "1"));
  assert.ok(steps.some(step => step.run?.includes("macos-runner-runtime.mjs package") && step.run.includes('"$GITHUB_SHA"')));
  assert.ok(steps.some(step => step.run?.includes("macos-runner-runtime.mjs install") && step.run.includes("await verifyRemoteProviderPack")));
  assert.equal(JSON.parse(read("packages/paperclip-runner/package.json")).dependencies["opencode-ai"], "1.18.34");
});

test("downloaded runtime inputs keep the image checkout clean", () => {
  const paths = [
    "docker/remote-runtimes/darwin-arm64.json",
    "docker/remote-runtimes/darwin-arm64.tar.gz",
    "docker/remote-runtimes/linux-arm64.json",
    "docker/remote-runtimes/linux-arm64.tar.gz",
    "docker/remote-runtimes/linux-x64.json",
    "docker/remote-runtimes/linux-x64.tar.gz",
  ];
  const ignored = execFileSync("git", ["check-ignore", "--no-index", ...paths], { cwd: new URL("..", import.meta.url), encoding: "utf8" });
  assert.deepEqual(ignored.trim().split("\n"), paths);
});

for (const [path, job, buildStep] of [
  [".github/workflows/docker.yml", "build-and-push", "Build and push by digest"],
  [".github/workflows/docker-merge-group.yml", "build", "Build image archive"],
]) {
  test(`${path} includes the native runtime in the source image and merge-queue image`, () => {
    const workflow = YAML.parse(read(path));
    assert.equal(workflow.jobs.macos_runner_runtime.uses, "./.github/workflows/macos-runner-runtime.yml");
    const build = workflow.jobs[job];
    assert.ok([build.needs].flat().includes("macos_runner_runtime"));
    const download = build.steps.find(step => step.name === "Download the native macOS SSH runtime");
    assert.equal(download.with.name, "${{ needs.macos_runner_runtime.outputs.artifact_name }}");
    assert.equal(download.with.path, "docker/remote-runtimes/");

    const buildxIndex = build.steps.findIndex(step => step.name === "Set up Docker Buildx");
    const crossIndex = build.steps.findIndex(step => step.name === "Package the cross-arch Linux SSH runtime");
    const imageIndex = build.steps.findIndex(step => step.name === buildStep);
    assert.ok(buildxIndex >= 0 && crossIndex > buildxIndex && crossIndex < imageIndex);

    const cross = build.steps[crossIndex];
    assert.match(cross.if, /needs\.runner_image\.outputs\.mode == 'published'/);
    assert.equal(cross.env.ARCH, "${{ matrix.arch }}");
    assert.equal(cross.env.RUNNER_BUILD_CONTEXTS, "${{ needs.runner_image.outputs.build_contexts }}");
    assert.equal(cross.env.RUNNER_INPUTS_DIGEST, "${{ needs.runner_image.outputs.inputs_digest }}");
    assert.equal(cross.env.RUNTIME_INPUTS_DIGEST, "${{ needs.macos_runner_runtime.outputs.inputs_digest }}");
    assert.equal(
      cross.run,
      'node scripts/macos-runner-runtime.mjs package-cross-linux "$ARCH" "$RUNNER_BUILD_CONTEXTS" "$RUNNER_INPUTS_DIGEST" "$RUNTIME_INPUTS_DIGEST" docker/remote-runtimes',
    );
  });
}

test("Core installs the additional Mac runtime without replacing the Linux pack contract", () => {
  const docker = read("Dockerfile");
  assert.match(docker, /COPY --exclude=docker\/remote-runtimes \. \./);
  assert.match(docker, /macos-runner-runtime\.mjs install .* "\$\{PAPERCLIP_BUILD_COMMIT\}"/);
  assert.match(docker, /ENV PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH=\/opt\/paperclip-runner\/provider-pack/);
});
