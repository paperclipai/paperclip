import fs from "node:fs";
import path from "node:path";

const srcMigrations = "src/migrations";
const distMigrations = "dist/migrations";
fs.rmSync(distMigrations, { recursive: true, force: true });
fs.mkdirSync(path.join(distMigrations, "meta"), { recursive: true });

for (const file of fs.readdirSync(srcMigrations)) {
  if (file.endsWith(".sql")) {
    fs.copyFileSync(path.join(srcMigrations, file), path.join(distMigrations, file));
  }
}
const journal = path.join(srcMigrations, "meta", "_journal.json");
if (fs.existsSync(journal)) {
  fs.copyFileSync(journal, path.join(distMigrations, "meta", "_journal.json"));
}
console.log("Copied migrations to dist/migrations");
