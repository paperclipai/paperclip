import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import test from "node:test";
import YAML from "yaml";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the macOS producer resolves cache hits on Linux without booting macos-15 and builds on macos-15 on miss", () => {
  const workflow = YAML.parse(read(".github/workflows/macos-runner-runtime.yml"));
  assert.deepEqual(workflow.permissions, { contents: "read", actions: "read" });
  assert.deepEqual(workflow.on.workflow_call.outputs, {
    artifact_name: { value: "${{ jobs.build.outputs.artifact_name || jobs.lookup.outputs.artifact_name }}" },
    inputs_digest: { value: "${{ jobs.build.outputs.inputs_digest || jobs.lookup.outputs.inputs_digest }}" },
    run_id: { value: "${{ jobs.lookup.outputs.cached_run_id }}" },
  });

  const lookup = workflow.jobs.lookup;
  assert.equal(lookup["runs-on"], "ubuntu-latest");
  assert.equal(lookup.steps.find(step => step.uses?.startsWith("actions/setup-node@")).with["node-version-file"], ".nvmrc");
  const lookupResolveLock = lookup.steps.findIndex(step => step.run === "node .github/scripts/resolve-stale-lockfile.mjs");
  const hashInputs = lookup.steps.findIndex(step => step.id === "cached");
  assert.ok(lookupResolveLock >= 0 && lookupResolveLock < hashInputs);
  assert.equal(lookup.steps[lookupResolveLock].if, undefined);
  assert.equal(lookup.outputs.artifact_name, "${{ steps.cached.outputs.artifact_name }}");
  assert.equal(lookup.outputs.inputs_digest, "${{ steps.cached.outputs.digest }}");
  assert.equal(lookup.outputs.cached_run_id, "${{ steps.cached.outputs.run_id }}");
  assert.equal(lookup.outputs.reused, "${{ steps.cached.outputs.run_id != '' }}");

  assert.equal(workflow.jobs.build["runs-on"], "macos-15");
  assert.equal(workflow.jobs.build.needs, "lookup");
  assert.equal(workflow.jobs.build.if, "needs.lookup.outputs.reused != 'true'");
  const steps = workflow.jobs.build.steps;
  assert.equal(steps.find(step => step.uses?.startsWith("actions/setup-node@")).with["node-version"], "24.21.0");
  assert.equal(steps.some(step => step.uses?.startsWith("actions/download-artifact@")), false);
  assert.deepEqual(workflow.jobs.verify_linux_controller.needs, ["lookup", "build"]);
  assert.equal(workflow.jobs.verify_linux_controller.if, "needs.lookup.outputs.reused != 'true'");
  assert.equal(workflow.jobs.verify_linux_controller.steps.find(step => step.uses?.startsWith("actions/setup-node@")).with["node-version-file"], ".nvmrc");
  const resolveLock = steps.findIndex(
    step => step.run === "node .github/scripts/resolve-stale-lockfile.mjs",
  );
  const runtimeInputs = steps.findIndex(step => step.id === "runtime_inputs");
  const install = steps.findIndex(step => step.run === "pnpm install --frozen-lockfile");
  assert.ok(resolveLock >= 0 && resolveLock < runtimeInputs && runtimeInputs < install);
  assert.equal(steps[resolveLock].if, undefined);
  assert.ok(steps.some(step => step.run?.includes("build:binary")));
  assert.ok(steps.some(step => step.run?.includes("qualify-opencode-runtime.test.mjs") && step.env?.PAPERCLIP_OPENCODE_QUALIFY === "1"));
  assert.ok(steps.some(step => step.run?.includes("macos-runner-runtime.mjs package") && step.run.includes('"$GITHUB_SHA"')));
  const pluginBuild = steps.findIndex(step => step.run === "node scripts/ensure-plugin-build-deps.mjs");
  const verify = steps.findIndex(step => step.run?.includes("macos-runner-runtime.mjs install") && step.run.includes("await verifyRemoteProviderPack"));
  assert.ok(install < pluginBuild && pluginBuild < verify);
  assert.equal(steps[pluginBuild].if, undefined);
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
    assert.equal(download.with["run-id"], "${{ needs.macos_runner_runtime.outputs.run_id || github.run_id }}");
    assert.equal(download.with["github-token"], "${{ needs.macos_runner_runtime.outputs.run_id != '' && github.token || '' }}");
    assert.equal(build.permissions.actions, "read");

    const buildxIndex = build.steps.findIndex(step => step.name === "Set up Docker Buildx");
    const cacheIndex = build.steps.findIndex(step => step.name === "Cache the cross-arch Linux SSH runtime");
    const crossIndex = build.steps.findIndex(step => step.name === "Package the cross-arch Linux SSH runtime");
    const verifyCacheIndex = build.steps.findIndex(step => step.name === "Verify cached cross-arch Linux SSH runtime");
    const imageIndex = build.steps.findIndex(step => step.name === buildStep);
    assert.ok(
      buildxIndex >= 0 &&
      cacheIndex > buildxIndex &&
      crossIndex > cacheIndex &&
      verifyCacheIndex > crossIndex &&
      verifyCacheIndex < imageIndex,
    );

    const cacheStep = build.steps[cacheIndex];
    assert.equal(cacheStep.id, "cross-linux-cache");
    assert.match(cacheStep.uses, /^actions\/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/);
    assert.match(cacheStep.if, /needs\.runner_image\.outputs\.mode == 'published'/);
    assert.equal(
      cacheStep.with.key,
      "cross-linux-ssh-v1-${{ matrix.arch }}-${{ needs.runner_image.outputs.inputs_digest }}-${{ needs.macos_runner_runtime.outputs.inputs_digest }}",
    );
    assert.match(cacheStep.with.path, /docker\/remote-runtimes\/linux-\*\.json/);
    assert.match(cacheStep.with.path, /docker\/remote-runtimes\/linux-\*\.tar\.gz/);

    const cross = build.steps[crossIndex];
    assert.match(cross.if, /needs\.runner_image\.outputs\.mode == 'published'/);
    assert.match(cross.if, /steps\.cross-linux-cache\.outputs\.cache-hit != 'true'/);
    assert.equal(cross.env.ARCH, "${{ matrix.arch }}");
    assert.equal(cross.env.RUNNER_BUILD_CONTEXTS, "${{ needs.runner_image.outputs.build_contexts }}");
    assert.equal(cross.env.RUNNER_INPUTS_DIGEST, "${{ needs.runner_image.outputs.inputs_digest }}");
    assert.equal(cross.env.RUNTIME_INPUTS_DIGEST, "${{ needs.macos_runner_runtime.outputs.inputs_digest }}");
    assert.equal(
      cross.run,
      'node scripts/macos-runner-runtime.mjs package-cross-linux "$ARCH" "$RUNNER_BUILD_CONTEXTS" "$RUNNER_INPUTS_DIGEST" "$RUNTIME_INPUTS_DIGEST" docker/remote-runtimes',
    );

    const verifyCached = build.steps[verifyCacheIndex];
    assert.match(verifyCached.if, /steps\.cross-linux-cache\.outputs\.cache-hit == 'true'/);
    assert.equal(verifyCached.env.ARCH, "${{ matrix.arch }}");
    assert.match(verifyCached.run, /test -s "docker\/remote-runtimes\/\$\{target\}\.json"/);
    assert.match(verifyCached.run, /test -s "docker\/remote-runtimes\/\$\{target\}\.tar\.gz"/);
  });
}

test("Core installs the additional Mac runtime without replacing the Linux pack contract", () => {
  const docker = read("Dockerfile");
  assert.match(docker, /COPY --exclude=docker\/remote-runtimes \. \./);
  assert.match(docker, /macos-runner-runtime\.mjs install .* "\$\{PAPERCLIP_BUILD_COMMIT\}"/);
  assert.match(docker, /ENV PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH=\/opt\/paperclip-runner\/provider-pack/);
});
