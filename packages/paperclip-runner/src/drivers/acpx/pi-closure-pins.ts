/**
 * Candidate closure pins from the isolated npm lock and official Node 24.21.0.
 * The non-Node graph is identical across targets, including platform resources.
 * Pi 1.7.0's lock has no os/cpu-specific packages, so the darwin pins are the
 * linux-x64 closure with each target's pinned Node executable (method checked
 * by reproducing all three Pi 1.0.0 pins).
 * Native platform execution and paid qualification remain separately required.
 * Changing any package, helper, extension or bootstrap requires regenerating all
 * three pins. Never accept a digest supplied only by an installed manifest.
 */
export const PI_DISTRIBUTION_CLOSURE_SHA256 = Object.freeze({
  "darwin-arm64": "0f412b4cca4549753e083324c3e1a851bbc380f042f9a1ff7fdbfdc7c145b1cb",
  "darwin-x64": "84d2c1bd61dd4ce49fcab8974d88da0f65291d819a32caf85c8b19af700e9629",
  "linux-x64": "f1369263b0d2e470f7e5daaac19cbbefc543bb2e920efbaafadaf534aaaba71e",
});
