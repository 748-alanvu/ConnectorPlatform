import type { BusinessProvider } from "@connector-platform/connector-core";
import {
  createHttpSimulatorTransport,
  dispatchSimulatedBatch,
} from "./dispatcher.js";
import {
  defaultEventKindForProvider,
  generateSignedWebhookBatch,
  type SimulatorEventKind,
} from "./generators.js";
import {
  verifyFacebookWebhookSignature,
  verifyTikTokWebhookSignature,
  verifyZaloWebhookSignature,
  type SignatureTamperMode,
} from "./signatures.js";

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const providerRaw = String(args.provider ?? "zalo");
  if (providerRaw !== "zalo" && providerRaw !== "facebook" && providerRaw !== "tiktok") {
    throw new Error(`Invalid --provider '${providerRaw}'. Use: zalo | facebook | tiktok`);
  }
  const provider: BusinessProvider = providerRaw;
  const accountIdentifier = String(args["account-id"] ?? `${provider}_sim_account_01`);
  const secret = String(args.secret ?? "sim_webhook_secret_key");
  const count = Math.max(1, Math.min(1000, Number(args.count ?? 10)));
  const invalidRatio =
    args["invalid-ratio"] !== undefined ? Number(args["invalid-ratio"]) : undefined;
  const signatureMode = (args["signature-mode"] as SignatureTamperMode | undefined) ?? "valid";
  const eventKind =
    (args["event-kind"] as SimulatorEventKind | undefined) ?? defaultEventKindForProvider(provider);
  const dryRun = args["dry-run"] === true;
  const target = String(args.target ?? "http://127.0.0.1:3000");

  const events = generateSignedWebhookBatch({
    provider,
    accountIdentifier,
    secret,
    eventKind,
    count,
    signatureMode,
    invalidRatio,
  });

  if (dryRun) {
    let validVerified = 0;
    let invalidVerified = 0;
    for (const ev of events) {
      let matches = false;
      if (provider === "zalo") {
        matches = verifyZaloWebhookSignature(
          String(ev.payload.app_id ?? "zalo_app_sim_2026"),
          ev.rawBody,
          String(ev.payload.timestamp ?? ""),
          secret,
          ev.headers["mac"] ?? "",
        );
      } else if (provider === "facebook") {
        matches = verifyFacebookWebhookSignature(
          ev.rawBody,
          secret,
          ev.headers["x-hub-signature-256"] ?? "",
        );
      } else {
        matches = verifyTikTokWebhookSignature(
          ev.rawBody,
          secret,
          ev.headers["x-tiktok-signature"] ?? "",
        );
      }
      if (matches) validVerified += 1;
      else invalidVerified += 1;
    }

    process.stdout.write(
      `${JSON.stringify(
        {
          mode: "dry-run",
          provider,
          event_kind: eventKind,
          total: events.length,
          valid_signatures: validVerified,
          invalid_signatures: invalidVerified,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const transport = createHttpSimulatorTransport(target);
  const summary = await dispatchSimulatedBatch(events, transport);
  process.stdout.write(
    `${JSON.stringify(
      {
        mode: "http",
        target,
        provider,
        event_kind: eventKind,
        total: summary.total,
        accepted: summary.accepted,
        rejected: summary.rejected,
        duplicates: summary.duplicates,
        errors: summary.errors,
        latency_ms_p95: summary.latency_ms_p95,
      },
      null,
      2,
    )}\n`,
  );

  if (summary.errors > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`Simulator CLI error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
