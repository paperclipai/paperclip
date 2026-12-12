import fs from "node:fs";
import path from "node:path";

const dirs = [
  ["src/onboarding-assets", "dist/onboarding-assets"],
  ["src/built-ins", "dist/built-ins"],
  ["src/services/scripts", "dist/services/scripts"],
];

for (const [src, dest] of dirs) {
  if (fs.existsSync(src)) {
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
  }
}

const runnerDist = "../packages/paperclip-runner/dist";
const vendorRunner = "dist/vendor/paperclip-runner";
if (fs.existsSync(runnerDist)) {
  fs.mkdirSync(vendorRunner, { recursive: true });
  fs.cpSync(runnerDist, vendorRunner, { recursive: true });
}

const filesToCopy = [
  "install-copilot-assets.mjs",
  "materialize-copilot-binary.mjs",
  "copilot-inner-distribution.mjs",
];

fs.mkdirSync("dist", { recursive: true });
for (const file of filesToCopy) {
  const src = path.join("../packages/paperclip-runner/scripts", file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join("dist", file));
  }
}

console.log("Successfully copied server build assets");
