import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Kho Xưởng Bình An — Standalone Subdomain Deployment (e.g. https://kho.<domain>, no `/kho` subpath).
 * Keeping root routing (`basePath: ""`) ensures clean PWA `start_url` (`/pwa`) and Supabase OAuth
 * Redirect URLs (`https://kho.<domain>/auth/callback`) isolated from any future marketing site.
 */
const nextConfig: NextConfig = {
  basePath: "",
  poweredByHeader: false,
  reactStrictMode: true,
  outputFileTracingRoot: path.join(__dirname, "../.."),
  serverExternalPackages: ["pg", "pg-native"],
  transpilePackages: [
    "@connector-platform/inventory",
    "@connector-platform/database",
    "@connector-platform/observability",
  ],
};

export default nextConfig;
