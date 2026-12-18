import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";

export interface MigrationPair {
  version: string;
  upFile: string;
  downFile: string;
  upSql: string;
  downSql: string;
  checksum: string;
}

export interface AppliedMigrationRecord {
  version: string;
  checksum: string;
  applied_at: Date;
}

export interface MigrationStatusItem {
  version: string;
  applied: boolean;
  appliedAt: Date | null;
  checksumMatches: boolean | null;
}

const MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(255) PRIMARY KEY,
  checksum VARCHAR(64) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export async function loadMigrationPairs(migrationsDir: string): Promise<MigrationPair[]> {
  const entries = await readdir(migrationsDir);
  const upFiles = entries.filter((f) => f.endsWith(".up.sql")).sort();

  const pairs: MigrationPair[] = [];
  for (const upFile of upFiles) {
    const version = upFile.replace(/\.up\.sql$/, "");
    const downFile = `${version}.down.sql`;
    if (!entries.includes(downFile)) {
      throw new Error(
        `Migration '${version}' is missing its mandatory rollback file '${downFile}'.`,
      );
    }

    const upSql = await readFile(path.join(migrationsDir, upFile), "utf8");
    const downSql = await readFile(path.join(migrationsDir, downFile), "utf8");

    pairs.push({
      version,
      upFile,
      downFile,
      upSql,
      downSql,
      checksum: sha256(upSql),
    });
  }

  return pairs;
}

async function ensureMigrationsTable(pool: Pool): Promise<void> {
  await pool.query(MIGRATIONS_TABLE_SQL);
}

async function getAppliedMigrations(pool: Pool): Promise<Map<string, AppliedMigrationRecord>> {
  await ensureMigrationsTable(pool);
  const res = await pool.query<AppliedMigrationRecord>(
    "SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC",
  );
  return new Map(res.rows.map((row) => [row.version, row]));
}

export async function getMigrationStatus(
  pool: Pool,
  migrationsDir: string,
): Promise<MigrationStatusItem[]> {
  const pairs = await loadMigrationPairs(migrationsDir);
  const appliedMap = await getAppliedMigrations(pool);

  return pairs.map((pair) => {
    const record = appliedMap.get(pair.version);
    return {
      version: pair.version,
      applied: Boolean(record),
      appliedAt: record?.applied_at ?? null,
      checksumMatches: record ? record.checksum === pair.checksum : null,
    };
  });
}

export async function migrateUp(pool: Pool, migrationsDir: string): Promise<string[]> {
  const pairs = await loadMigrationPairs(migrationsDir);
  const appliedMap = await getAppliedMigrations(pool);
  const newlyApplied: string[] = [];

  for (const pair of pairs) {
    const existing = appliedMap.get(pair.version);
    if (existing) {
      if (existing.checksum !== pair.checksum) {
        throw new Error(
          `Checksum mismatch for already-applied migration '${pair.version}'. Refusing to continue.`,
        );
      }
      continue;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(pair.upSql);
      await client.query(
        "INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)",
        [pair.version, pair.checksum],
      );
      await client.query("COMMIT");
      newlyApplied.push(pair.version);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw new Error(
        `Failed applying migration '${pair.version}': ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      client.release();
    }
  }

  return newlyApplied;
}

export async function migrateDown(
  pool: Pool,
  migrationsDir: string,
  steps = 1,
): Promise<string[]> {
  const pairs = await loadMigrationPairs(migrationsDir);
  const pairByVersion = new Map(pairs.map((p) => [p.version, p]));

  await ensureMigrationsTable(pool);
  const res = await pool.query<{ version: string }>(
    "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT $1",
    [steps],
  );

  const rolledBack: string[] = [];
  for (const row of res.rows) {
    const pair = pairByVersion.get(row.version);
    if (!pair) {
      throw new Error(`Cannot rollback unknown migration '${row.version}' (file missing).`);
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(pair.downSql);
      await client.query("DELETE FROM schema_migrations WHERE version = $1", [pair.version]);
      await client.query("COMMIT");
      rolledBack.push(pair.version);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw new Error(
        `Failed rolling back migration '${pair.version}': ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      client.release();
    }
  }

  return rolledBack;
}

export async function migrateDownAll(pool: Pool, migrationsDir: string): Promise<string[]> {
  const pairs = await loadMigrationPairs(migrationsDir);
  return migrateDown(pool, migrationsDir, Math.max(pairs.length, 100));
}
