import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "@connector-platform/observability";
import { createDatabasePool } from "./pool.js";
import { getMigrationStatus, migrateDown, migrateDownAll, migrateUp } from "./migrator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const migrationsDir = path.join(repoRoot, "infrastructure/migrations");

function loadLocalEnv(): void {
  const envPath = path.join(repoRoot, ".env");
  if (!existsSync(envPath)) {
    return;
  }
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    const val = line.slice(eqIndex + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  const logger = createLogger({ service: "db-migrator" });
  const command = process.argv[2] ?? "status";
  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    logger.error("DATABASE_URL is not set. Provide it in .env or environment variables.");
    process.exitCode = 1;
    return;
  }

  const pool = createDatabasePool({ connectionString: databaseUrl, max: 2 });
  try {
    if (command === "up") {
      const applied = await migrateUp(pool, migrationsDir);
      logger.info("Migrations applied", { count: applied.length, versions: applied });
    } else if (command === "down") {
      const arg = process.argv[3];
      const rolledBack =
        arg === "all"
          ? await migrateDownAll(pool, migrationsDir)
          : await migrateDown(pool, migrationsDir, arg ? Number(arg) : 1);
      logger.info("Migrations rolled back", { count: rolledBack.length, versions: rolledBack });
    } else if (command === "status") {
      const status = await getMigrationStatus(pool, migrationsDir);
      logger.info("Migration status", { migrations: status });
    } else {
      logger.error("Unknown migration command. Use: up | down [steps|all] | status", { command });
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
