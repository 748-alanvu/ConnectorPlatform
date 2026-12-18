import { NextResponse } from "next/server";

import { getDemoCrmSnapshot } from "@/lib/crm-store";

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(getDemoCrmSnapshot());
}
