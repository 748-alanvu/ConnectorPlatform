import type { NextConfig } from "next";

/**
 * Kho Xưởng Bình An — Standalone Subdomain Deployment (e.g. https://kho.<domain>, no `/kho` subpath).
 * Keeping root routing (`basePath: ""`) ensures clean PWA `start_url` (`/pwa`) and Supabase OAuth
 * Redirect URLs (`https://kho.<domain>/auth/callback`) isolated from any future marketing site.
 */
const nextConfig: NextConfig = {
  basePath: "",
  poweredByHeader: false,
  reactStrictMode: true,
  transpilePackages: ["@connector-platform/inventory"],
};

export default nextConfig;
