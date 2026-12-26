type ReactModule = typeof import("react");
type ReactDomModule = typeof import("react-dom");

let hostModules: { react: ReactModule; reactDom: ReactDomModule } | null = null;
let bridgeInitPromise: Promise<void> | null = null;

/**
 * Registers the host's React and ReactDOM instances so the full plugin bridge
 * (and its host UI widget wrappers) can be initialized on demand when the
 * first plugin UI bundle is actually imported.
 */
export function registerPluginBridgeHost(
  react: ReactModule,
  reactDom: ReactDomModule,
): void {
  hostModules = { react, reactDom };
}

export function resetPluginBridgeHostForTests(): void {
  hostModules = null;
  bridgeInitPromise = null;
}

/**
 * Ensures `globalThis.__paperclipPluginBridge__` is populated before a plugin
 * UI module is rewritten and imported. No-ops if the bridge is already
 * initialized or if no host was registered (e.g. unit tests exercising the
 * uninitialized fallback path).
 */
export async function ensurePluginBridge(): Promise<void> {
  if (globalThis.__paperclipPluginBridge__ || !hostModules) return;
  if (!bridgeInitPromise) {
    const { react, reactDom } = hostModules;
    bridgeInitPromise = import("./bridge-init")
      .then(({ initPluginBridge }) => {
        if (!globalThis.__paperclipPluginBridge__) {
          initPluginBridge(react, reactDom);
        }
      })
      .finally(() => {
        bridgeInitPromise = null;
      });
  }
  await bridgeInitPromise;
}
