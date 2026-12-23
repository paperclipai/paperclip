import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { testEnvironment } from "@paperclipai/adapter-opencode-local/server";

describe("opencode_local environment diagnostics", () => {
  it("reports a missing working directory as an error when cwd is absolute", async () => {
    const cwd = path.join(
      os.tmpdir(),
      `paperclip-opencode-local-cwd-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      "workspace",
    );

    await fs.rm(path.dirname(cwd), { recursive: true, force: true });

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "opencode_local",
      config: {
        command: process.execPath,
        cwd,
        env: { XDG_CONFIG_HOME: path.join(cwd, "config") },
      },
    });

    expect(result.checks.some((check) => check.code === "opencode_cwd_invalid")).toBe(true);
    expect(result.checks.some((check) => check.level === "error")).toBe(true);
    expect(result.status).toBe("fail");
  });

  it("treats an empty OPENAI_API_KEY override as missing", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-env-empty-key-"));
    // This case tests environment precedence, not model-discovery retry delays.
    const fakeOpencode = path.join(cwd, "opencode");
    await fs.writeFile(fakeOpencode, "#!/bin/sh\necho openai/test-model\n", { mode: 0o755 });
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-host-value";

    try {
      const result = await testEnvironment({
        companyId: "company-1",
        adapterType: "opencode_local",
        config: {
          command: fakeOpencode,
          cwd,
          env: {
            OPENAI_API_KEY: "",
            XDG_CONFIG_HOME: path.join(cwd, "config"),
          },
        },
      });

      const missingCheck = result.checks.find((check) => check.code === "opencode_openai_api_key_missing");
      expect(missingCheck).toBeTruthy();
      expect(missingCheck?.hint).toContain("empty");
    } finally {
      if (originalOpenAiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAiKey;
      }
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }, 10_000);

  it("classifies ProviderModelNotFoundError probe output as model-unavailable warning", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-env-probe-cwd-"));
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-env-probe-bin-"));
    const fakeOpencode = path.join(binDir, "opencode");
    const script = [
      "#!/bin/sh",
      "echo 'ProviderModelNotFoundError: ProviderModelNotFoundError' 1>&2",
      "echo 'data: { providerID: \"openai\", modelID: \"gpt-5.3-codex\", suggestions: [] }' 1>&2",
      "exit 1",
      "",
    ].join("\n");

    try {
      await fs.writeFile(fakeOpencode, script, "utf8");
      await fs.chmod(fakeOpencode, 0o755);

      const result = await testEnvironment({
        companyId: "company-1",
        adapterType: "opencode_local",
        config: {
          command: fakeOpencode,
          cwd,
          env: { XDG_CONFIG_HOME: path.join(cwd, "config") },
        },
      });

      const modelCheck = result.checks.find((check) => check.code === "opencode_hello_probe_model_unavailable");
      expect(modelCheck).toBeTruthy();
      expect(modelCheck?.level).toBe("warn");
      expect(result.status).toBe("warn");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(binDir, { recursive: true, force: true });
    }
  }, 10_000);

  it("maps GEMINI_API_KEY to GOOGLE_GENERATIVE_AI_API_KEY for OpenCode probes and respects blank managed isolation", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-env-gemini-cwd-"));
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-env-gemini-bin-"));
    const fakeOpencode = path.join(binDir, "opencode");
    const script = [
      "#!/bin/sh",
      "if [ \"$1\" = \"models\" ]; then",
      "  echo 'google/gemini-2.5-flash'",
      "  exit 0",
      "fi",
      "if [ -z \"$GOOGLE_GENERATIVE_AI_API_KEY\" ]; then",
      "  echo 'Google Generative AI API key is missing. Pass it using the apiKey parameter or the GOOGLE_GENERATIVE_AI_API_KEY environment variable.' 1>&2",
      "  exit 1",
      "fi",
      "if [ \"$GOOGLE_GENERATIVE_AI_API_KEY\" != \"explicit-gemini-key\" ]; then",
      "  echo \"unexpected key: $GOOGLE_GENERATIVE_AI_API_KEY\" 1>&2",
      "  exit 1",
      "fi",
      "printf '{\"type\":\"text\",\"part\":{\"text\":\"hello\"}}\n'",
      "exit 0",
      "",
    ].join("\n");
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGoogleGenAi = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    process.env.GEMINI_API_KEY = "ambient-gemini-key";
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "ambient-google-gen-ai-key";

    try {
      await fs.writeFile(fakeOpencode, script, { mode: 0o755 });

      const direct = await testEnvironment({
        companyId: "company-1",
        adapterType: "opencode_local",
        config: {
          command: fakeOpencode,
          cwd,
          model: "google/gemini-2.5-flash",
          env: {
            GEMINI_API_KEY: "explicit-gemini-key",
            XDG_CONFIG_HOME: path.join(cwd, "config"),
          },
        },
      });
      expect(direct.status).toBe("pass");
      expect(direct.checks.some((check) => check.code === "opencode_hello_probe_passed")).toBe(true);

      const isolated = await testEnvironment({
        companyId: "company-1",
        adapterType: "opencode_local",
        config: {
          command: fakeOpencode,
          cwd,
          model: "google/gemini-2.5-flash",
          managedAiConnection: true,
          env: {
            GEMINI_API_KEY: "",
            GOOGLE_GENERATIVE_AI_API_KEY: "",
            XDG_CONFIG_HOME: path.join(cwd, "config-isolated"),
          },
        },
      });
      expect(isolated.status).not.toBe("pass");
      expect(isolated.checks.some((check) => check.code === "opencode_hello_probe_auth_required")).toBe(true);
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevGoogleGenAi === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      else process.env.GOOGLE_GENERATIVE_AI_API_KEY = prevGoogleGenAi;
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(binDir, { recursive: true, force: true });
    }
  }, 15_000);
});
