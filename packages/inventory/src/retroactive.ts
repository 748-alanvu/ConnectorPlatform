import { createHash, randomBytes } from "node:crypto";
import type { EodJobScheduleConfig, RetroactiveEmailDispatch } from "./types.js";

export const EOD_JOB_SCHEDULE: EodJobScheduleConfig = {
  job_name: "EOD_WAC_AND_NXT_SNAPSHOT",
  window_start: "22:00",
  window_end: "23:59",
  timezone: "Asia/Ho_Chi_Minh",
  utc_offset: "+07:00",
  cron_local: "0 22 * * *",
  cron_utc: "0 15 * * *",
  retroactive_max_months: 1,
};

/**
 * Returns YYYY-MM-DD in Vietnam time (UTC+7 / Asia/Ho_Chi_Minh).
 */
export function getVietnamTodayIso(now: Date = new Date()): string {
  const vnMs = now.getTime() + 7 * 60 * 60 * 1000;
  return new Date(vnMs).toISOString().slice(0, 10);
}

/**
 * Computes exact 1-month retroactive cutoff date (matching PostgreSQL `date - INTERVAL '1 month'`).
 */
export function computeOneMonthCutoffDate(referenceDateIso: string): string {
  const [yStr, mStr, dStr] = referenceDateIso.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  let targetYear = y;
  let targetMonth = m - 1;
  if (targetMonth < 1) {
    targetMonth = 12;
    targetYear -= 1;
  }
  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const clampedDay = Math.min(d, daysInTargetMonth);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

export function isWithinOneMonthRetroactiveWindow(
  documentDateIso: string,
  referenceDateIso: string = getVietnamTodayIso(),
): { allowed: boolean; cutoffDate: string; referenceDate: string } {
  const cutoffDate = computeOneMonthCutoffDate(referenceDateIso);
  return {
    allowed: documentDateIso >= cutoffDate,
    cutoffDate,
    referenceDate: referenceDateIso,
  };
}

export function hashApprovalToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function generateOneTimeApprovalToken(ttlHours = 24): {
  rawToken: string;
  tokenHash: string;
  expiresAt: string;
} {
  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = hashApprovalToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();
  return { rawToken, tokenHash, expiresAt };
}

export async function dispatchRetroactiveApprovalEmail(params: {
  requestId: string;
  entityNo: string;
  entityType: string;
  actionType: string;
  documentDate: string;
  reason: string;
  toEmail: string;
  rawToken: string;
  appBaseUrl?: string;
}): Promise<RetroactiveEmailDispatch> {
  const baseUrl = (
    params.appBaseUrl ||
    process.env.NEXT_PUBLIC_APP_URL ||
    "https://kho.binhan.vn"
  ).replace(/\/+$/, "");

  const approvalUrl =
    `${baseUrl}/approvals/retroactive?request_id=${encodeURIComponent(params.requestId)}` +
    `&token=${encodeURIComponent(params.rawToken)}`;

  const subject = `[Kho Xưởng Bình An] Yêu cầu duyệt ${params.actionType === "CANCEL" ? "HỦY" : "SỬA"} hồi tố ${params.entityNo} (${params.documentDate})`;
  const htmlBody = [
    `<p>Chào Anh/Chị,</p>`,
    `<p>Có một yêu cầu <strong>${params.actionType}</strong> hồi tố cho chứng từ <strong>${params.entityNo}</strong> (${params.entityType}, ngày ${params.documentDate}).</p>`,
    `<p><strong>Lý do:</strong> ${params.reason}</p>`,
    `<p>Vui lòng đăng nhập đúng tài khoản có quyền phê duyệt tại liên kết dùng 1 lần sau (có hiệu lực 24 giờ):</p>`,
    `<p><a href="${approvalUrl}">${approvalUrl}</a></p>`,
    `<p>Sau khi duyệt, hệ thống sẽ áp dụng bút toán bù trừ bất biến và đánh dấu chạy lại giá vốn &amp; chốt tồn đầu kỳ NXT trong khung 22:00–23:59 (UTC+7).</p>`,
  ].join("");

  const resendKey = process.env.RESEND_API_KEY?.trim();
  const webhookUrl = process.env.INVENTORY_EMAIL_WEBHOOK_URL?.trim();
  const fromEmail = process.env.INVENTORY_EMAIL_FROM?.trim() || "Kho Xuong Binh An <noreply@binhan.vn>";

  try {
    if (resendKey) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${resendKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [params.toEmail],
          subject,
          html: htmlBody,
        }),
      });
      if (res.ok) {
        return {
          mode: "SENT_RESEND",
          to: params.toEmail,
          subject,
          approval_url: approvalUrl,
          sent_at: new Date().toISOString(),
        };
      }
    } else if (webhookUrl) {
      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: params.toEmail,
          subject,
          html: htmlBody,
          request_id: params.requestId,
          approval_url: approvalUrl,
        }),
      });
      if (res.ok) {
        return {
          mode: "SENT_WEBHOOK",
          to: params.toEmail,
          subject,
          approval_url: approvalUrl,
          sent_at: new Date().toISOString(),
        };
      }
    }
  } catch {
    // Graceful fallback when running offline / in sandbox / without mail credentials
  }

  return {
    mode: "LOGGED_DEV",
    to: params.toEmail,
    subject,
    approval_url: approvalUrl,
    sent_at: new Date().toISOString(),
  };
}
