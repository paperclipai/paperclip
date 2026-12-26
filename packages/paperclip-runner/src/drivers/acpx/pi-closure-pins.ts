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
  "darwin-arm64": "654f90b1634e6454e1cc3f13e5ae7141b8e7cc9c555b74521930468620dde4a5",
  "darwin-x64": "8d01842a8156428ef2053ce9fa698e40b2c610fd2abc8184b3d37e6a445c6f13",
  "linux-x64": "dfbef1d5a2d85fd3b354967cb4477b7b4e938e4880cd87b205d2ce9a5ecc70bc",
});
