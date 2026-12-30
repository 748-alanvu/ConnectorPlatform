import { NextRequest, NextResponse } from "next/server";
import { EOD_JOB_SCHEDULE, InventoryError } from "@connector-platform/inventory";
import { getInventoryService } from "@/lib/server-store";

/**
 * Scheduled End-of-Day Job Endpoint (22:00-23:59 Asia/Ho_Chi_Minh / UTC+7 -> 15:00 UTC).
 * Idempotent & guarded by PostgreSQL `pg_try_advisory_xact_lock`.
 */
async function executeEodCron(req: NextRequest) {
  const configuredSecret = process.env.CRON_SECRET?.trim();
  if (configuredSecret) {
    const authHeader = req.headers.get("authorization") ?? "";
    if (authHeader !== `Bearer ${configuredSecret}`) {
      return NextResponse.json(
        { error: { code: "UNAUTHORIZED", message: "Thiếu hoặc sai CRON_SECRET." } },
        { status: 401 },
      );
    }
  }

  try {
    const targetDate = req.nextUrl.searchParams.get("target_date") ?? undefined;
    const fromDate = req.nextUrl.searchParams.get("from_date") ?? undefined;
    const service = getInventoryService();
    const result = await service.runEodWacAndSnapshotJob(
      { userId: "eod-cron-scheduler", role: "OWNER" },
      { target_date: targetDate, from_date: fromDate },
    );
    return NextResponse.json({
      data: result,
      schedule: EOD_JOB_SCHEDULE,
    });
  } catch (err) {
    if (err instanceof InventoryError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.statusCode },
      );
    }
    return NextResponse.json(
      { error: { code: "EOD_JOB_ERROR", message: err instanceof Error ? err.message : "Lỗi chạy job cuối ngày." } },
      { status: 500 },
    );
  }
}

export async function GET(req: NextRequest) {
  return executeEodCron(req);
}

export async function POST(req: NextRequest) {
  return executeEodCron(req);
}
