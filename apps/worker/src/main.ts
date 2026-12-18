import { AdapterRegistry, type ImplementationMode } from "@connector-platform/connector-core";
import { FacebookAdapter } from "@connector-platform/connector-facebook";
import { TikTokAdapter } from "@connector-platform/connector-tiktok";
import { ZaloOAAdapter } from "@connector-platform/connector-zalo-oa";
import { createDatabasePool, type Pool } from "@connector-platform/database";
import { createLogger } from "@connector-platform/observability";
import { createQueueClient } from "@connector-platform/queue";
import { ConnectorWorkerRuntime, processNextQueueJob } from "./index.js";

function resolveMode(val: string | undefined): ImplementationMode {
  if (val === "REAL_PROVIDER" || val === "SIMULATED" || val === "PENDING_PERMISSION") {
    return val;
  }
  return "SIMULATED";
}

async function main(): Promise<void> {
  const logger = createLogger({ service: "connector-worker" });
  const connectionString = process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL;
  const masterKey = process.env.MASTER_ENCRYPTION_KEY;

  let pool: Pool | undefined;
  let onTick: (() => Promise<boolean>) | undefined;

  if (connectionString && masterKey) {
    pool = createDatabasePool({ connectionString });
    const queue = await createQueueClient(pool);
    const adapters = new AdapterRegistry();
    adapters.register(
      new ZaloOAAdapter({ implementationMode: resolveMode(process.env.ZALO_IMPLEMENTATION_MODE) }),
    );
    adapters.register(
      new FacebookAdapter({
        implementationMode: resolveMode(process.env.FACEBOOK_IMPLEMENTATION_MODE),
      }),
    );
    adapters.register(
      new TikTokAdapter({
        implementationMode: resolveMode(process.env.TIKTOK_IMPLEMENTATION_MODE),
      }),
    );
    logger.info("Worker queue backend initialized", { backend: queue.backend });
    onTick = () =>
      processNextQueueJob({
        pool: pool!,
        queue,
        adapters,
        masterEncryptionKey: masterKey,
        logger,
      });
  }

  const worker = new ConnectorWorkerRuntime({ logger, onTick });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info("Graceful worker shutdown initiated", { signal });
    await worker.stop();
    if (pool) {
      await pool.end();
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  worker.start();
}

main().catch((error) => {
  process.stderr.write(
    `Fatal worker startup error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
