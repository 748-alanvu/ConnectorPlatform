import { NextRequest, NextResponse } from "next/server";

import {
  ingestCanonicalWebhookEvent,
  recordRejectedSignature,
  verifyConnectorWebhookSignature,
} from "@/lib/crm-store";

/**
 * Consumer Webhook Receiver for Demo CRM (Spec Section 8.5 & ADR-005).
 * Reads exact raw bytes, verifies HMAC-SHA256 `X-Connector-Signature` before parsing JSON.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const secret = process.env.DEMO_CRM_WEBHOOK_SECRET ?? "";
  const timestamp = request.headers.get("x-connector-timestamp") ?? "";
  const signature = request.headers.get("x-connector-signature") ?? "";
  const deliveryId = request.headers.get("x-connector-delivery-id");

  const rawBody = await request.text();

  if (!secret) {
    return NextResponse.json(
      { error: "DEMO_CRM_WEBHOOK_SECRET is not configured on Demo CRM." },
      { status: 500 },
    );
  }

  const valid = verifyConnectorWebhookSignature({
    timestamp,
    rawBody,
    secret,
    signatureHeader: signature,
  });

  if (!valid) {
    recordRejectedSignature();
    return NextResponse.json(
      {
        error: {
          code: "INVALID_WEBHOOK_SIGNATURE",
          message: "HMAC-SHA256 verification failed for X-Connector-Signature.",
        },
      },
      { status: 401 },
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: { code: "INVALID_JSON", message: "Webhook body is not valid JSON." } },
      { status: 400 },
    );
  }

  ingestCanonicalWebhookEvent(parsed, deliveryId);

  return NextResponse.json({
    received: true,
    delivery_id: deliveryId,
    event_id: parsed.event_id ?? null,
  });
}
