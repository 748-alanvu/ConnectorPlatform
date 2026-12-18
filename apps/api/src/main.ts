import { AdapterRegistry, type ImplementationMode } from "@connector-platform/connector-core";
import { FacebookAdapter } from "@connector-platform/connector-facebook";
import { TikTokAdapter } from "@connector-platform/connector-tiktok";
import { ZaloOAAdapter } from "@connector-platform/connector-zalo-oa";
import { createDatabasePool, type Pool } from "@connector-platform/database";
import { createLogger, getProcessMemorySnapshot } from "@connector-platform/observability";
import { createQueueClient, type QueueClient } from "@connector-platform/queue";
import { buildConnectorServer } from "./index.js";

function resolveMode(val: string | undefined): ImplementationMode {
  if (val === "REAL_PROVIDER" || val === "SIMULATED" || val === "PENDING_PERMISSION") {
    return val;
  }
  return "SIMULATED";
}

async function main(): Promise<void> {
  const logger = createLogger({ service: "connector-server" });
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "127.0.0.1";

  const connectionString = process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL;
  let pool: Pool | undefined;
  let queue: QueueClient | undefined;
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

  if (connectionString) {
    pool = createDatabasePool({ connectionString });
    queue = await createQueueClient(pool);
    logger.info("Queue backend initialized for connector-server", { backend: queue.backend });
  }

  const server = buildConnectorServer({
    pool,
    queue,
    adapters,
    masterEncryptionKey: process.env.MASTER_ENCRYPTION_KEY,
    logger,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info("Graceful shutdown initiated", { signal });
    try {
      await server.close();
      if (pool) {
        await pool.end();
      }
      logger.info("connector-server stopped cleanly");
      process.exit(0);
    } catch (error) {
      logger.error("Error during graceful shutdown", { error });
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await server.listen({ port, host });
  logger.info("connector-server listening", {
    host,
    port,
    memory: getProcessMemorySnapshot(),
  });
}

main().catch((error) => {
  process.stderr.write(
    `Fatal startup error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
