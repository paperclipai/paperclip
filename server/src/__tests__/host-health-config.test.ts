import { describe, expect, it } from "vitest";
import {
  EXTERNAL_SIGN_OUT_URL_ENV_KEY,
  getConfiguredHostHealthContracts,
  HOST_HEALTH_CONFIG_ENV_KEY,
  resolveHostHealthContracts,
  resolveSafeHttpUrl,
  resolveSafeSignOutUrl,
} from "../services/host-health-config.js";
import { deriveLegacyCloudHostHealthContracts } from "../services/cloud-instance.js";

describe("host-health-config", () => {
  it("returns empty contracts when neither generic config nor legacy fallback is set", () => {
    expect(getConfiguredHostHealthContracts({})).toBeUndefined();
    expect(resolveHostHealthContracts({})).toEqual({});
  });

  it("parses complete generic host contracts for a non-Cloud deployment", () => {
    const env = {
      [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
        auth: {
          externalSignInUrl: "https://auth.acme.example/sign-in",
          externalSignOutUrl: "/acme/logout",
          providerLabel: "Acme Host",
        },
        features: {
          companyCreation: {
            mode: "external",
            externalUrl: "https://portal.acme.example/orgs/new",
          },
          organizationPortfolioUrl: "https://portal.acme.example/orgs",
          companyRenameRenumbersPrefix: true,
          managedByLabel: "Acme Host",
          managedRuntime: true,
          managedOAuthBroker: true,
          trialInferenceAvailable: false,
        },
        connectorPolicy: {
          yieldCustomerOAuthToAggregators: true,
          yieldOverrides: { github: "native", slack: "yield" },
        },
      }),
    };

    expect(resolveHostHealthContracts(env)).toEqual({
      auth: {
        externalSignInUrl: "https://auth.acme.example/sign-in",
        externalSignOutUrl: "/acme/logout",
        providerLabel: "Acme Host",
      },
      features: {
        companyCreation: {
          mode: "external",
          externalUrl: "https://portal.acme.example/orgs/new",
        },
        organizationPortfolioUrl: "https://portal.acme.example/orgs",
        companyRenameRenumbersPrefix: true,
        managedByLabel: "Acme Host",
        managedRuntime: true,
        managedOAuthBroker: true,
        trialInferenceAvailable: false,
      },
      connectorPolicy: {
        yieldCustomerOAuthToAggregators: true,
        yieldOverrides: { github: "native", slack: "yield" },
      },
    });
  });

  it("gives explicit generic host config precedence over legacy Cloud fallback values", () => {
    const legacyFallback = deriveLegacyCloudHostHealthContracts({
      stackId: "stack-1",
      stackSlug: "acme",
      accountGroupId: "group-1",
      primaryHost: "acme.paperclip.app",
      cloudOrigin: "https://app.paperclip.app",
    });

    const env = {
      [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
        auth: {
          externalSignInUrl: "https://sso.custom.example/entry",
          externalSignOutUrl: "https://sso.custom.example/logout",
          providerLabel: "Custom SSO",
        },
        features: {
          companyCreation: { mode: "local" },
          managedByLabel: "Custom Ops",
          trialInferenceAvailable: false,
        },
        connectorPolicy: {
          yieldCustomerOAuthToAggregators: false,
          yieldOverrides: { box: "native" },
        },
      }),
    };

    expect(resolveHostHealthContracts(env, { legacyFallback, localCompanyCreationForbidden: false })).toEqual({
      auth: {
        externalSignInUrl: "https://sso.custom.example/entry",
        externalSignOutUrl: "https://sso.custom.example/logout",
        providerLabel: "Custom SSO",
      },
      features: {
        companyCreation: { mode: "local" },
        organizationPortfolioUrl: "https://app.paperclip.app/orgs?manage=1",
        companyRenameRenumbersPrefix: true,
        managedByLabel: "Custom Ops",
        managedRuntime: true,
        managedOAuthBroker: true,
        trialInferenceAvailable: false,
      },
      connectorPolicy: {
        yieldCustomerOAuthToAggregators: false,
        yieldOverrides: { box: "native" },
      },
    });
  });

  it("never advertises companyCreation.mode='local' when local company creation is forbidden by the server", () => {
    const legacyFallback = deriveLegacyCloudHostHealthContracts({
      stackId: "stack-1",
      stackSlug: "acme",
      accountGroupId: "group-1",
      primaryHost: "acme.paperclip.app",
      cloudOrigin: "https://app.paperclip.app",
    });

    const withCloudFallback = resolveHostHealthContracts(
      {
        [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
          features: { companyCreation: { mode: "local" }, managedByLabel: "Custom Ops" },
        }),
      },
      { legacyFallback, localCompanyCreationForbidden: true },
    );
    expect(withCloudFallback.features?.companyCreation).toEqual({
      mode: "external",
      externalUrl: "https://app.paperclip.app/stacks/new",
    });
    expect(withCloudFallback.features?.managedByLabel).toBe("Custom Ops");

    const withoutFallback = resolveHostHealthContracts(
      {
        [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
          features: { companyCreation: { mode: "local" } },
        }),
      },
      { localCompanyCreationForbidden: true },
    );
    expect(withoutFallback.features?.companyCreation).toEqual({
      mode: "unavailable",
      externalUrl: null,
    });

    const withNonLocalOverride = resolveHostHealthContracts(
      {
        [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
          features: {
            companyCreation: {
              mode: "external",
              externalUrl: "https://portal.custom.example/orgs/new",
            },
          },
        }),
      },
      { legacyFallback, localCompanyCreationForbidden: true },
    );
    expect(withNonLocalOverride.features?.companyCreation).toEqual({
      mode: "external",
      externalUrl: "https://portal.custom.example/orgs/new",
    });
  });

  it("rejects unsafe URLs safely and fails closed on unsafe external sign-in and company creation URLs", () => {
    expect(resolveSafeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(resolveSafeHttpUrl("file:///etc/passwd")).toBeNull();
    expect(resolveSafeHttpUrl("//evil.example/path")).toBeNull();
    expect(resolveSafeSignOutUrl("//evil.example/logout")).toBeNull();
    expect(resolveSafeSignOutUrl("javascript:alert(1)")).toBeNull();
    expect(resolveSafeSignOutUrl("/\\evil.example/logout")).toBeNull();
    expect(resolveSafeSignOutUrl("/host/logout?next=/")).toBe("/host/logout?next=/");
    expect(resolveSafeSignOutUrl("https://auth.example.test/logout")).toBe("https://auth.example.test/logout");

    const env = {
      [EXTERNAL_SIGN_OUT_URL_ENV_KEY]: "//evil.example/logout",
      [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
        auth: {
          externalSignInUrl: "javascript:alert(1)",
          externalSignOutUrl: "//evil.example/logout",
          providerLabel: "Acme",
        },
        features: {
          companyCreation: {
            mode: "external",
            externalUrl: "javascript:alert(1)",
            unavailableMessage: "Contact your operator.",
          },
          organizationPortfolioUrl: "file:///etc/passwd",
        },
      }),
    };

    expect(resolveHostHealthContracts(env)).toEqual({
      auth: {
        externalSignInUrl: null,
        providerLabel: "Acme",
      },
      features: {
        companyCreation: {
          mode: "unavailable",
          externalUrl: null,
          unavailableMessage: "Contact your operator.",
        },
        organizationPortfolioUrl: null,
      },
    });
  });

  it("ignores malformed JSON without throwing", () => {
    expect(resolveHostHealthContracts({ [HOST_HEALTH_CONFIG_ENV_KEY]: "{not-json" })).toEqual({});
    expect(resolveHostHealthContracts({ [HOST_HEALTH_CONFIG_ENV_KEY]: "[]" })).toEqual({});
  });

  it("layers PAPERCLIP_HOST_HEALTH_CONFIG connectorPolicy.yieldOverrides over PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES", () => {
    expect(
      resolveHostHealthContracts({
        PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES: '{"box":"yield","slack":"yield"}',
        [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
          connectorPolicy: {
            yieldCustomerOAuthToAggregators: true,
            yieldOverrides: { box: "native" },
          },
        }),
      }),
    ).toEqual({
      connectorPolicy: {
        yieldCustomerOAuthToAggregators: true,
        yieldOverrides: { box: "native", slack: "yield" },
      },
    });
  });
});
