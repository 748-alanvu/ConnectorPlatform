import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

const requiredDistEntries = [
  "packages/observability/dist/index.js",
  "packages/database/dist/index.js",
  "packages/inventory/dist/index.js",
];

const missing = requiredDistEntries.filter((rel) => !existsSync(path.join(repoRoot, rel)));

if (missing.length > 0) {
  console.log(
    `[inventory-web prebuild] Building missing workspace dependencies: ${missing.join(", ")}`,
  );
  execSync("pnpm --filter @connector-platform/inventory-web^... build", {
    cwd: repoRoot,
    stdio: "inherit",
  });
}
