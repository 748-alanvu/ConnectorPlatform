"use client";

import React from "react";
import { canConfirmDestructiveAction } from "@/lib/ui-labels";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  itemLabel: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  blockedReason?: string | null;
  reasonInputLabel?: string;
  reasonValue?: string;
  onReasonChange?: (value: string) => void;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

export function ConfirmDialog({
  open,
  title,
  itemLabel,
  description,
  confirmLabel,
  cancelLabel = "Đóng",
  blockedReason,
  reasonInputLabel,
  reasonValue,
  onReasonChange,
  busy = false,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  if (!open) return null;

  const isBlocked = Boolean(blockedReason);
  const confirmDisabled = !canConfirmDestructiveAction(blockedReason, busy);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      style={{ zIndex: 1100 }}
    >
      <div
        className="modal-box"
        style={{
          maxWidth: 480,
          width: "100%",
          display: "flex",
          flexDirection: "column",
          gap: 14,
          border: "1px solid #fecaca",
        }}
      >
        <div>
          <h3 id="confirm-dialog-title" style={{ margin: 0, fontSize: 16.5, color: "#991b1b" }}>
            {title}
          </h3>
          <div
            style={{
              marginTop: 8,
              padding: "8px 12px",
              borderRadius: 8,
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              fontSize: 13,
              fontWeight: 700,
              color: "#0f172a",
            }}
          >
            {itemLabel}
          </div>
        </div>

        <p style={{ margin: 0, fontSize: 13, color: "#374151", lineHeight: 1.55 }}>
          {description}
        </p>

        {isBlocked && (
          <div
            role="alert"
            style={{
              padding: "10px 12px",
              borderRadius: 8,
              background: "#fef2f2",
              border: "1px solid #fecaca",
              color: "#991b1b",
              fontSize: 12.5,
              fontWeight: 600,
              lineHeight: 1.5,
            }}
          >
            {blockedReason}
          </div>
        )}

        {!isBlocked && reasonInputLabel && onReasonChange && (
          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5, fontWeight: 600, color: "#1f2937" }}>
            <span>{reasonInputLabel}</span>
            <input
              type="text"
              className="input"
              disabled={busy}
              value={reasonValue ?? ""}
              onChange={(e) => onReasonChange(e.target.value)}
              placeholder="Nhập lý do..."
            />
          </label>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
          <button
            type="button"
            className="btn btn-outline"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={confirmDisabled}
            onClick={() => {
              if (!confirmDisabled) {
                void onConfirm();
              }
            }}
            style={{
              padding: "8px 14px",
              borderRadius: 8,
              border: `1px solid ${confirmDisabled ? "#d1d5db" : "#dc2626"}`,
              background: confirmDisabled ? "#f3f4f6" : "#dc2626",
              color: confirmDisabled ? "#9ca3af" : "#ffffff",
              fontWeight: 700,
              fontSize: 13,
              cursor: confirmDisabled ? "not-allowed" : "pointer",
            }}
          >
            {busy ? "Đang xử lý..." : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
