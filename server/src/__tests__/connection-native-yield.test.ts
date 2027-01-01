import { describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import {
  createNativeConnectorYield,
  getNativeConnectorYieldOverrides,
  NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY,
} from "../services/connection-native-yield.js";
import { HOST_HEALTH_CONFIG_ENV_KEY } from "../services/host-health-config.js";

describe("connection-native-yield", () => {
  const slack = getConnectableAppDefinition("slack")!;
  const box = getConnectableAppDefinition("box")!;
  const cloudEnv = { PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token" };

  it("parses valid deployment overrides and reflects env updates", () => {
    const env: Record<string, string | undefined> = {
      ...cloudEnv,
      [NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY]: '{"slack":"yield","box":"native"}',
    };
    expect(getNativeConnectorYieldOverrides(env)).toEqual({ slack: "yield", box: "native" });
    const yields = createNativeConnectorYield({}, env);
    expect(yields(slack)).toBe(true);
    expect(yields(box)).toBe(false);

    delete env[NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY];
    expect(getNativeConnectorYieldOverrides(env)).toBeUndefined();
    const defaultYields = createNativeConnectorYield({}, env);
    expect(defaultYields(slack)).toBe(false);
    expect(defaultYields(box)).toBe(true);
  });

  it("ignores invalid deployment overrides without echoing the supplied value", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    try {
      for (const raw of [
        "not-json",
        '["slack"]',
        '{"slack":"bogus"}',
        '{"Bad_Slug":"native"}',
      ]) {
        expect(getNativeConnectorYieldOverrides({ [NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY]: raw })).toBeUndefined();
      }
      expect(warn).toHaveBeenCalledTimes(4);
      for (const call of warn.mock.calls) {
        expect(String(call[0])).toBe(`${NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY} is invalid; using connector defaults`);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("never yields native connectors on self-hosted instances unless configured via host health policy", () => {
    const yields = createNativeConnectorYield({}, {
      [NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY]: '{"slack":"yield","box":"yield"}',
    });
    expect(yields(slack)).toBe(false);
    expect(yields(box)).toBe(false);
  });

  it("applies PAPERCLIP_HOST_HEALTH_CONFIG connectorPolicy yieldOverrides and yieldCustomerOAuthToAggregators identically to health", () => {
    // Cloud deployment overriding Box to native via PAPERCLIP_HOST_HEALTH_CONFIG.
    const cloudWithBoxNative = {
      ...cloudEnv,
      [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
        connectorPolicy: {
          yieldOverrides: { box: "native", slack: "yield" },
        },
      }),
    };
    expect(getNativeConnectorYieldOverrides(cloudWithBoxNative)).toEqual({ box: "native", slack: "yield" });
    const cloudYields = createNativeConnectorYield({}, cloudWithBoxNative);
    expect(cloudYields(box)).toBe(false);
    expect(cloudYields(slack)).toBe(true);

    // Explicit PAPERCLIP_HOST_HEALTH_CONFIG overrides legacy env var for the same slug while merging distinct slugs.
    const mergedEnv = {
      ...cloudEnv,
      [NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY]: '{"box":"yield","slack":"yield"}',
      [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
        connectorPolicy: {
          yieldOverrides: { box: "native" },
        },
      }),
    };
    expect(getNativeConnectorYieldOverrides(mergedEnv)).toEqual({ box: "native", slack: "yield" });
    const mergedYields = createNativeConnectorYield({}, mergedEnv);
    expect(mergedYields(box)).toBe(false);
    expect(mergedYields(slack)).toBe(true);

    // Cloud deployment disabling aggregator yielding via PAPERCLIP_HOST_HEALTH_CONFIG.
    const cloudDisabled = createNativeConnectorYield({}, {
      ...cloudEnv,
      [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
        connectorPolicy: { yieldCustomerOAuthToAggregators: false },
      }),
    });
    expect(cloudDisabled(box)).toBe(false);
    expect(cloudDisabled(slack)).toBe(false);

    // Non-Cloud host enabling aggregator yielding and overrides via PAPERCLIP_HOST_HEALTH_CONFIG.
    const nonCloudEnabled = createNativeConnectorYield({}, {
      [HOST_HEALTH_CONFIG_ENV_KEY]: JSON.stringify({
        connectorPolicy: {
          yieldCustomerOAuthToAggregators: true,
          yieldOverrides: { box: "native", slack: "yield" },
        },
      }),
    });
    expect(nonCloudEnabled(box)).toBe(false);
    expect(nonCloudEnabled(slack)).toBe(true);
  });
});
