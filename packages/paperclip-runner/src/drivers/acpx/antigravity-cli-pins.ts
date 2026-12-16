// Compiled-in copy of antigravity-cli-distributions.json; antigravity-cli-pins.test.ts
// keeps the two equal. A file read at launch never establishes trust.
export const ANTIGRAVITY_CLI_DISTRIBUTION = {
  version: "1.5.19",
  build: "1.5.19-4821414830800896",
  args: [
    "acp"
  ],
  environment: {
    AGY_CLI_DISABLE_AUTO_UPDATE: "1"
  },
  platforms: {
    "darwin-arm64": {
      executable: "agy",
      closureSha256: "83d5143264b2f6e944eae9dda9dbdb489e2a7805b2c5246990bf4756e0f6502c",
      entries: [
        {
          path: "agy",
          sha256: "757cf6cc4e88ca128a797d8275991537af0cc7943fbefc1c207332d32aabf0f7",
          size: 229574304,
          executable: true
        }
      ]
    },
    "darwin-x64": {
      executable: "agy",
      closureSha256: "4d9bca68a74eefbea4aa2545eb50b36afbd5c5b81d9f1278388611f89ec0a0ca",
      entries: [
        {
          path: "agy",
          sha256: "f991bce221d115f5fb3e1fae509d6f22aeaa68a904c05f236749dc20fe5ac1dc",
          size: 239536144,
          executable: true
        }
      ]
    },
    "linux-x64": {
      executable: "agy",
      closureSha256: "8af424d013ce999900951e707888199ad63f4681ef8c5a5cd4ccae43ba60bfe6",
      entries: [
        {
          path: "agy",
          sha256: "1030610322de110757a2e4b811187ba06ff14a81a8f1cb10ac66935690250cbe",
          size: 281375456,
          executable: true
        }
      ]
    },
    "linux-arm64": {
      executable: "agy",
      closureSha256: "abbc84893dde911e12878bb611f9e068796686259efcaf9a2bd2e312a4626c8e",
      entries: [
        {
          path: "agy",
          sha256: "f7eb360ab67f74f8307302fc5948775155be3a68b65763fe3c62aceda728a968",
          size: 263475936,
          executable: true
        }
      ]
    }
  }
} as const;

export type AntigravityCliTarget = keyof typeof ANTIGRAVITY_CLI_DISTRIBUTION.platforms;
