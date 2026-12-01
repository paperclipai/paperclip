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
  "darwin-arm64": "14dbc2b713de99a87d7247c336f6db11d01c72111f2fc14503b61e619180ca10",
  "darwin-x64": "4db678edccc316296a5ea05e46445c6707e4ebf31253653156c15af24e40cf94",
  "linux-x64": "385141f7c5a0ee1865651561bc4704ae519c7587564930a4a846d16757d23465",
});
