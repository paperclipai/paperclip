import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverPiModels,
  ensurePiModelConfiguredAndAvailable,
  listPiModels,
  resetPiModelsCacheForTests,
} from "./models.js";

describe("pi models", () => {
  afterEach(() => {
    delete process.env.PAPERCLIP_PI_COMMAND;
    resetPiModelsCacheForTests();
  });

  it("returns an empty list when discovery command is unavailable", async () => {
    process.env.PAPERCLIP_PI_COMMAND = "__paperclip_missing_pi_command__";
    await expect(listPiModels()).resolves.toEqual([]);
  });

  it("rejects when model is missing", async () => {
    await expect(
      ensurePiModelConfiguredAndAvailable({ model: "" }),
    ).rejects.toThrow("Pi requires `adapterConfig.model`");
  });

  it("rejects when discovery cannot run for configured model", async () => {
    process.env.PAPERCLIP_PI_COMMAND = "__paperclip_missing_pi_command__";
    await expect(
      ensurePiModelConfiguredAndAvailable({
        model: "xai/grok-4",
      }),
    ).rejects.toThrow();
  });

  it("does not embed the model catalogue when the configured model is unavailable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "paperclip-pi-models-"));
    const command = join(directory, "pi");
    const modelIds = Array.from({ length: 13 }, (_, index) => `provider/model-${index}`);
    await writeFile(
      command,
      `#!/bin/sh\nprintf 'provider  model\\n';\n${modelIds
        .map((id) => {
          const [provider, model] = id.split("/");
          return `printf '${provider}  ${model}\\n'`;
        })
        .join(";\n")}\n`,
    );
    await chmod(command, 0o755);

    try {
      await expect(
        ensurePiModelConfiguredAndAvailable({
          command,
          model: "provider/missing",
        }),
      ).rejects.toMatchObject({
        message:
          "Configured Pi model is unavailable: provider/missing. 13 models are available; list them with `pi --list-models`.",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("prefers the stdout model list over stderr warnings", async () => {
    const directory = await mkdtemp(join(tmpdir(), "paperclip-pi-models-"));
    const command = join(directory, "pi");
    await writeFile(
      command,
      [
        "#!/bin/sh",
        `printf 'Warning: No models match pattern "openai/*"\\n' >&2`,
        `printf 'Warning: No models match pattern "anthropic/*"\\n' >&2`,
        `printf 'provider       model\\n'`,
        `printf 'anthropic      claude-opus-5-5\\n'`,
        `printf 'deepseek       deepseek-v4-pro\\n'`,
        "",
      ].join("\n"),
    );
    await chmod(command, 0o755);

    try {
      const models = await discoverPiModels({ command });
      expect(models.map((entry) => entry.id)).toEqual([
        "anthropic/claude-opus-5-5",
        "deepseek/deepseek-v4-pro",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("falls back to the stderr model list when stdout only has warnings", async () => {
    const directory = await mkdtemp(join(tmpdir(), "paperclip-pi-models-"));
    const command = join(directory, "pi");
    await writeFile(
      command,
      [
        "#!/bin/sh",
        `printf 'Warning:  no  models  configured\n'`,
        `printf 'provider  model\n' >&2`,
        `printf 'xai  grok-4\n' >&2`,
        `printf 'anthropic  claude-opus-5-5\n' >&2`,
        "",
      ].join("\n"),
    );
    await chmod(command, 0o755);
    try {
      const models = await discoverPiModels({ command });
      expect(models.map((entry) => entry.id)).toEqual([
        "anthropic/claude-opus-5-5",
        "xai/grok-4",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("ignores warning lines that would otherwise parse as a model", async () => {
    const directory = await mkdtemp(join(tmpdir(), "paperclip-pi-models-"));
    const command = join(directory, "pi");
    await writeFile(
      command,
      [
        "#!/bin/sh",
        `printf 'Warning:  provider  model\\n' >&2`,
        `printf 'Warning:  openai  gpt-5\\n' >&2`,
        "",
      ].join("\n"),
    );
    await chmod(command, 0o755);

    try {
      await expect(discoverPiModels({ command })).resolves.toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("ignores warning lines in stdout while keeping the model list", async () => {
    const directory = await mkdtemp(join(tmpdir(), "paperclip-pi-models-"));
    const command = join(directory, "pi");
    await writeFile(
      command,
      [
        "#!/bin/sh",
        `printf 'Warning:  no  models  configured\\n'`,
        `printf 'Warning:  openai  gpt-5\\n'`,
        `printf 'provider  model\\n'`,
        `printf 'xai  grok-4\\n'`,
        "",
      ].join("\n"),
    );
    await chmod(command, 0o755);

    try {
      const models = await discoverPiModels({ command });
      expect(models.map((entry) => entry.id)).toEqual(["xai/grok-4"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
