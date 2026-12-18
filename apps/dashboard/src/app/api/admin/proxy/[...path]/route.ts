import { NextResponse, type NextRequest } from "next/server";

async function forwardToConnector(
  request: NextRequest,
  pathSegments: string[],
): Promise<NextResponse> {
  const baseUrl = (process.env.CONNECTOR_API_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
  const apiKey = process.env.CONNECTOR_TENANT_API_KEY ?? "";
  const search = request.nextUrl.search;
  const targetUrl = `${baseUrl}/${pathSegments.join("/")}${search}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }

  let bodyText: string | undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    bodyText = await request.text();
    headers["Content-Type"] = "application/json";
  }

  try {
    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      ...(bodyText !== undefined ? { body: bodyText } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await upstream.text();
    try {
      return NextResponse.json(JSON.parse(text), { status: upstream.status });
    } catch {
      return new NextResponse(text, { status: upstream.status });
    }
  } catch (error) {
    return NextResponse.json(
      {
        error: {
          code: "UPSTREAM_UNREACHABLE",
          message:
            error instanceof Error ? error.message : "Unable to reach Connector Platform server.",
        },
      },
      { status: 502 },
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path } = await context.params;
  return forwardToConnector(request, path);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path } = await context.params;
  return forwardToConnector(request, path);
}
