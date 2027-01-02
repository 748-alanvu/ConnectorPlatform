"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";

export type ToastVariant = "success" | "info" | "warning" | "error";

export interface ToastItem {
  id: string;
  variant: ToastVariant;
  message: string;
  title?: string;
  durationMs?: number;
}

export interface PushToastOptions {
  variant?: ToastVariant;
  title?: string;
  errorCode?: string | null;
  durationMs?: number;
}

export const TOAST_MAX_VISIBLE = 3;

export const TOAST_DURATION_MS: Readonly<Record<ToastVariant, number>> = {
  success: 3500,
  info: 4000,
  warning: 6000,
  error: 8000,
};

export const TOAST_PALETTES: Readonly<
  Record<ToastVariant, { bg: string; border: string; text: string; accent: string }>
> = {
  success: { bg: "#ECFDF5", border: "#A7F3D0", text: "#065F46", accent: "#059669" },
  info: { bg: "#EFF6FF", border: "#BFDBFE", text: "#1E3A8A", accent: "#1D4ED8" },
  warning: { bg: "#FFFBEB", border: "#FDE68A", text: "#78350F", accent: "#D97706" },
  error: { bg: "#FEF2F2", border: "#FECACA", text: "#7F1D1D", accent: "#DC2626" },
};

const WARNING_ERROR_CODES = new Set<string>([
  "EXPORT_DATE_RANGE_EXCEEDED",
  "EXPORT_ROW_LIMIT_EXCEEDED",
  "SKIPPED_LOCKED",
  "DEMO_TOOLS_LOCKED",
  "RETROACTIVE_PERIOD_EXCEEDED",
  "INSUFFICIENT_STOCK",
]);

/**
 * Maps known API error codes to appropriate semantic toast variants.
 * Export limit errors (`EXPORT_DATE_RANGE_EXCEEDED`, `EXPORT_ROW_LIMIT_EXCEEDED`)
 * always render as `warning` instead of harsh error or navy banner.
 */
export function resolveToastVariantFromApiError(
  errorCode?: string | null,
  fallback: ToastVariant = "error",
): ToastVariant {
  const code = (errorCode ?? "").trim().toUpperCase();
  if (code && WARNING_ERROR_CODES.has(code)) {
    return "warning";
  }
  return fallback;
}

/**
 * Infers a clean semantic variant when a caller passes only a message string.
 */
export function inferToastVariant(message: string, explicit?: ToastVariant): ToastVariant {
  if (explicit) return explicit;
  const lower = message.trim().toLowerCase();
  if (
    lower.includes("vượt quá giới hạn") ||
    lower.includes("không tự cắt bớt") ||
    lower.includes("vui lòng") ||
    lower.includes("không có quyền") ||
    lower.includes("thiếu quyền") ||
    lower.includes("chưa chọn") ||
    lower.includes("đang chạy ở tiến trình khác")
  ) {
    return "warning";
  }
  if (
    lower.startsWith("lỗi") ||
    lower.includes("không thể") ||
    lower.includes("thất bại") ||
    lower.includes("không hợp lệ") ||
    lower.includes("không khớp") ||
    lower.includes("không tìm thấy") ||
    lower.startsWith("http ")
  ) {
    return "error";
  }
  if (
    lower.includes("đã mở biểu mẫu") ||
    lower.includes("đã tồn tại đầy đủ") ||
    lower.includes("đã xác nhận trước đó")
  ) {
    return "info";
  }
  return "success";
}

export function useToastQueue(maxVisible: number = TOAST_MAX_VISIBLE) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const seqRef = useRef(0);

  const dismissToast = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clearToasts = useCallback(() => {
    for (const timer of timersRef.current.values()) {
      clearTimeout(timer);
    }
    timersRef.current.clear();
    setToasts([]);
  }, []);

  const pushToast = useCallback(
    (message: string, variantOrOptions?: ToastVariant | PushToastOptions) => {
      const opts: PushToastOptions =
        typeof variantOrOptions === "string"
          ? { variant: variantOrOptions }
          : (variantOrOptions ?? {});
      const variant = opts.errorCode
        ? resolveToastVariantFromApiError(opts.errorCode, opts.variant ?? "error")
        : inferToastVariant(message, opts.variant);
      const durationMs = opts.durationMs ?? TOAST_DURATION_MS[variant];

      seqRef.current += 1;
      const id = `toast-${Date.now()}-${seqRef.current}`;
      const nextItem: ToastItem = {
        id,
        variant,
        message,
        title: opts.title,
        durationMs,
      };

      setToasts((prev) => {
        const next = [...prev, nextItem];
        if (next.length > maxVisible) {
          const evicted = next.slice(0, next.length - maxVisible);
          for (const old of evicted) {
            const oldTimer = timersRef.current.get(old.id);
            if (oldTimer) {
              clearTimeout(oldTimer);
              timersRef.current.delete(old.id);
            }
          }
          return next.slice(-maxVisible);
        }
        return next;
      });

      if (durationMs > 0) {
        const timer = setTimeout(() => {
          timersRef.current.delete(id);
          setToasts((prev) => prev.filter((item) => item.id !== id));
        }, durationMs);
        timersRef.current.set(id, timer);
      }

      return id;
    },
    [maxVisible],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  return { toasts, pushToast, dismissToast, clearToasts };
}

function ToastStatusIcon({ variant }: { variant: ToastVariant }) {
  const accent = TOAST_PALETTES[variant].accent;
  if (variant === "success") {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        className="toast-icon"
      >
        <circle cx="10" cy="10" r="9" fill={accent} fillOpacity="0.14" stroke={accent} strokeWidth="1.6" />
        <path d="M6.2 10.2L8.8 12.8L14 7.4" stroke={accent} strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (variant === "info") {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        className="toast-icon"
      >
        <circle cx="10" cy="10" r="9" fill={accent} fillOpacity="0.14" stroke={accent} strokeWidth="1.6" />
        <path d="M10 9V14" stroke={accent} strokeWidth="1.9" strokeLinecap="round" />
        <circle cx="10" cy="6.2" r="1.1" fill={accent} />
      </svg>
    );
  }
  if (variant === "warning") {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        className="toast-icon"
      >
        <path
          d="M9.13 3.25C9.52 2.58 10.48 2.58 10.87 3.25L18.14 15.75C18.52 16.42 18.04 17.25 17.27 17.25H2.73C1.96 17.25 1.48 16.42 1.86 15.75L9.13 3.25Z"
          fill={accent}
          fillOpacity="0.14"
          stroke={accent}
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
        <path d="M10 7.6V11.8" stroke={accent} strokeWidth="1.9" strokeLinecap="round" />
        <circle cx="10" cy="14.4" r="1.05" fill={accent} />
      </svg>
    );
  }
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      className="toast-icon"
    >
      <circle cx="10" cy="10" r="9" fill={accent} fillOpacity="0.14" stroke={accent} strokeWidth="1.6" />
      <path d="M7.2 7.2L12.8 12.8M12.8 7.2L7.2 12.8" stroke={accent} strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

export interface ToastMessageBoxProps {
  items: readonly ToastItem[];
  onDismiss: (id: string) => void;
}

export function ToastMessageBox({ items, onDismiss }: ToastMessageBoxProps) {
  if (items.length === 0) return null;
  const visibleItems = items.slice(-TOAST_MAX_VISIBLE);

  return (
    <div className="toast-stack" aria-live="polite" aria-relevant="additions text">
      {visibleItems.map((item) => {
        const isAlert = item.variant === "error" || item.variant === "warning";
        return (
          <div
            key={item.id}
            role={isAlert ? "alert" : "status"}
            aria-live={item.variant === "error" ? "assertive" : "polite"}
            className={`toast-item toast-item--${item.variant}`}
          >
            <ToastStatusIcon variant={item.variant} />
            <div className="toast-body">
              {item.title && <div className="toast-title">{item.title}</div>}
              <div className="toast-message">{item.message}</div>
            </div>
            <button
              type="button"
              className="toast-close"
              aria-label="Đóng thông báo"
              onClick={() => onDismiss(item.id)}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
