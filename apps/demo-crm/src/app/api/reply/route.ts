import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

/**
 * Proxies an outbound reply from Demo CRM to Connector Platform `POST /v1/messages`
 * with mandatory `Idempotency-Key` header (Spec Section 8.4 & ADR-005).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const apiUrl = (process.env.CONNECTOR_API_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
  const apiKey = process.env.CONNECTOR_TENANT_API_KEY ?? "";

  if (!apiKey) {
    return NextResponse.json(
      { error: "CONNECTOR_TENANT_API_KEY is not configured on Demo CRM." },
      { status: 500 },
    );
  }

  const body = (await request.json().catch(() => null)) as {
    connection_id?: string;
    conversation_id?: string;
    text?: string;
    idempotency_key?: string;
  } | null;

  if (!body?.connection_id || !body.conversation_id || !body.text) {
    return NextResponse.json(
      { error: "connection_id, conversation_id, and text are required." },
      { status: 400 },
    );
  }

  const idempotencyKey = body.idempotency_key?.trim() || `demo-crm-${randomUUID()}`;

  try {
    const upstream = await fetch(`${apiUrl}/v1/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        connection_id: body.connection_id,
        conversation_id: body.conversation_id,
        content_type: "text",
        text: body.text,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const text = await upstream.text();
    return new NextResponse(text, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("content-type") ?? "application/json",
      },
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: "Failed to reach Connector Platform /v1/messages.",
        detail: err instanceof Error ? err.message : String(err),
      },
      { status: 502 },
    );
  }
}
