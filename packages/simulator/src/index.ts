import type { BusinessProvider } from "@connector-platform/connector-core";

export * from "./signatures.js";
export * from "./generators.js";
export * from "./dispatcher.js";

export const SIMULATOR_SUPPORTED_PROVIDERS: readonly BusinessProvider[] = [
  "zalo",
  "facebook",
  "tiktok",
] as const;
