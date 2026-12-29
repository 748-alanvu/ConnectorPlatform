import { defineConfig } from "vitest/config";
import path from "node:path";

const rootDir = __dirname;

export default defineConfig({
  resolve: {
    alias: {
      "@connector-platform/contracts": path.resolve(rootDir, "packages/contracts/src/index.ts"),
      "@connector-platform/canonical-events": path.resolve(
        rootDir,
        "packages/canonical-events/src/index.ts",
      ),
      "@connector-platform/connector-core": path.resolve(
        rootDir,
        "packages/connector-core/src/index.ts",
      ),
      "@connector-platform/database": path.resolve(rootDir, "packages/database/src/index.ts"),
      "@connector-platform/inventory": path.resolve(rootDir, "packages/inventory/src/index.ts"),
      "@connector-platform/queue": path.resolve(rootDir, "packages/queue/src/index.ts"),
      "@connector-platform/auth": path.resolve(rootDir, "packages/auth/src/index.ts"),
      "@connector-platform/credentials": path.resolve(rootDir, "packages/credentials/src/index.ts"),
      "@connector-platform/observability": path.resolve(
        rootDir,
        "packages/observability/src/index.ts",
      ),
      "@connector-platform/simulator": path.resolve(rootDir, "packages/simulator/src/index.ts"),
      "@connector-platform/webhook-gateway": path.resolve(
        rootDir,
        "apps/webhook-gateway/src/index.ts",
      ),
      "@connector-platform/api": path.resolve(rootDir, "apps/api/src/index.ts"),
      "@connector-platform/worker": path.resolve(rootDir, "apps/worker/src/index.ts"),
      "@connector-platform/connector-zalo-oa": path.resolve(
        rootDir,
        "connectors/zalo-oa/src/index.ts",
      ),
      "@connector-platform/connector-facebook": path.resolve(
        rootDir,
        "connectors/facebook/src/index.ts",
      ),
      "@connector-platform/connector-tiktok": path.resolve(
        rootDir,
        "connectors/tiktok/src/index.ts",
      ),
    },
  },
  test: {
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
