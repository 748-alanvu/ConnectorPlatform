import { NextRequest, NextResponse } from "next/server";

/**
 * Submits a human-confirmed MANUAL_CAPTURE lead from Demo CRM Quick Capture Form
 * to Connector Platform `POST /v1/events/manual-capture` (DEC-012 & OQ-13).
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

  const payload = await request.text();

  try {
    const upstream = await fetch(`${apiUrl}/v1/events/manual-capture`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: payload,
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
        error: "Failed to reach Connector Platform /v1/events/manual-capture.",
        detail: err instanceof Error ? err.message : String(err),
      },
      { status: 502 },
    );
  }
}
