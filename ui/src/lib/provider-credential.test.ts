import { describe, expect, it } from "vitest";
import {
  applySetupCredentialConfig,
  resolveSetupCredentialBinding,
} from "./provider-credential";

describe("provider credential setup helpers", () => {
  it("ignores auto-selected organization or personal secrets when an explicit raw API key is entered", () => {
    expect(
      resolveSetupCredentialBinding({
        adapterType: "opencode_local",
        nativeCursorCloud: false,
        apiKey: "AIza-explicit-key",
        providerBinding: {
          type: "secret_ref",
          secretId: "stale-org-secret",
          version: "latest",
        },
        savedOrganizationSecretId: "org-secret-1",
        hasSavedUserKey: true,
        envKey: "GEMINI_API_KEY",
      }),
    ).toBeNull();
  });

  it("falls back to explicit binding, then org secret, then personal secret when raw API key is blank", () => {
    expect(
      resolveSetupCredentialBinding({
        adapterType: "opencode_local",
        nativeCursorCloud: false,
        apiKey: "   ",
        providerBinding: null,
        savedOrganizationSecretId: "org-secret-1",
        hasSavedUserKey: true,
        envKey: "GEMINI_API_KEY",
      }),
    ).toEqual({
      type: "secret_ref",
      secretId: "org-secret-1",
      version: "latest",
    });

    expect(
      resolveSetupCredentialBinding({
        adapterType: "opencode_local",
        nativeCursorCloud: false,
        apiKey: "",
        providerBinding: null,
        savedOrganizationSecretId: null,
        hasSavedUserKey: true,
        envKey: "GEMINI_API_KEY",
      }),
    ).toEqual({
      type: "user_secret_ref",
      key: "GEMINI_API_KEY",
      version: "latest",
    });
  });

  it("strips stale provider secret refs and Google aliases when testing a raw API key on a multi-provider setup draft", () => {
    const config: Record<string, unknown> = {
      model: "google/gemini-2.5-flash",
      env: {
        OPENROUTER_API_KEY: {
          type: "secret_ref",
          secretId: "deleted-openrouter-secret",
          version: "latest",
        },
        GEMINI_API_KEY: {
          type: "secret_ref",
          secretId: "stale-gemini-secret",
          version: "latest",
        },
        GOOGLE_GENERATIVE_AI_API_KEY: {
          type: "secret_ref",
          secretId: "stale-google-genai-secret",
          version: "latest",
        },
        CUSTOM_FLAG: "keep-me",
      },
    };

    applySetupCredentialConfig(config, {
      adapterType: "opencode_local",
      envKey: "GEMINI_API_KEY",
      apiKey: "AIza-explicit-key",
      binding: null,
      multiProvider: true,
      isSetupDraft: true,
    });

    expect(config.env).toEqual({ CUSTOM_FLAG: "keep-me" });
  });

  it("removes the env object completely when all stale provider refs are cleared", () => {
    const config: Record<string, unknown> = {
      model: "google/gemini-2.5-flash",
      env: {
        OPENROUTER_API_KEY: {
          type: "secret_ref",
          secretId: "deleted-openrouter-secret",
          version: "latest",
        },
      },
    };

    applySetupCredentialConfig(config, {
      adapterType: "opencode_local",
      envKey: "GEMINI_API_KEY",
      apiKey: "AIza-explicit-key",
      binding: null,
      multiProvider: true,
      isSetupDraft: true,
    });

    expect(config).toEqual({ model: "google/gemini-2.5-flash" });
  });

  it("replaces stale other-provider bindings and Google aliases when applying a saved binding on a multi-provider draft", () => {
    const config: Record<string, unknown> = {
      model: "google/gemini-2.5-flash",
      env: {
        OPENROUTER_API_KEY: {
          type: "secret_ref",
          secretId: "old-openrouter-secret",
          version: "latest",
        },
        GOOGLE_GENERATIVE_AI_API_KEY: {
          type: "secret_ref",
          secretId: "old-google-genai-secret",
          version: "latest",
        },
      },
    };

    applySetupCredentialConfig(config, {
      adapterType: "opencode_local",
      envKey: "GEMINI_API_KEY",
      apiKey: "",
      binding: {
        type: "secret_ref",
        secretId: "gemini-org-secret",
        version: "latest",
      },
      multiProvider: true,
      isSetupDraft: true,
    });

    expect(config.env).toEqual({
      GEMINI_API_KEY: {
        type: "secret_ref",
        secretId: "gemini-org-secret",
        version: "latest",
      },
    });
  });
});
