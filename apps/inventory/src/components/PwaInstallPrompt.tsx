"use client";

import React, { useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

function isStandaloneMode(): boolean {
  if (typeof window === "undefined") return false;
  const mediaMatch =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  const iosStandalone = Boolean(
    (window.navigator as Navigator & { standalone?: boolean }).standalone,
  );
  return mediaMatch || iosStandalone;
}

export function PwaInstallPrompt({
  variant = "banner",
}: {
  variant?: "banner" | "menu-item";
}) {
  const [standalone, setStandalone] = useState(true);
  const [dismissed, setDismissed] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    setStandalone(isStandaloneMode());

    const mql =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(display-mode: standalone)")
        : null;
    const onDisplayChange = () => setStandalone(isStandaloneMode());
    mql?.addEventListener?.("change", onDisplayChange);

    const onBeforeInstall = (ev: Event) => {
      ev.preventDefault();
      setDeferredPrompt(ev as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);

    return () => {
      mql?.removeEventListener?.("change", onDisplayChange);
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
    };
  }, []);

  if (standalone) {
    return null;
  }

  const handleNativeInstall = async () => {
    if (!deferredPrompt) return;
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === "accepted") {
        setStandalone(true);
        setShowGuide(false);
      }
      setDeferredPrompt(null);
    } catch {
      // Fall back to guided steps already visible in modal
    }
  };

  return (
    <>
      {variant === "banner" ? (
        !dismissed && (
          <div
            role="region"
            aria-label="Cài đặt ứng dụng Kho Xưởng Bình An"
            style={{
              background: "linear-gradient(135deg, #1B498E 0%, #245CB0 100%)",
              color: "#fff",
              borderRadius: 12,
              padding: "10px 12px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              boxShadow: "0 4px 12px rgba(27, 73, 142, 0.18)",
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 800, fontSize: 12.5 }}>
                📲 Cài đặt ứng dụng Kho Xưởng Bình An
              </div>
              <div style={{ fontSize: 11, opacity: 0.92, marginTop: 2 }}>
                Mở nhanh toàn màn hình như app trên iPhone &amp; Android
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                onClick={() => setShowGuide(true)}
                style={{
                  background: "#EAB308",
                  color: "#111827",
                  border: "none",
                  borderRadius: 8,
                  padding: "6px 10px",
                  fontSize: 11.5,
                  fontWeight: 800,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Cài đặt ứng dụng
              </button>
              <button
                type="button"
                aria-label="Ẩn thông báo cài đặt"
                onClick={() => setDismissed(true)}
                style={{
                  background: "rgba(255,255,255,0.18)",
                  color: "#fff",
                  border: "none",
                  borderRadius: 6,
                  width: 24,
                  height: 24,
                  cursor: "pointer",
                  fontWeight: 700,
                }}
              >
                ×
              </button>
            </div>
          </div>
        )
      ) : (
        <button
          type="button"
          className="sidebar-logout-btn"
          style={{ padding: "6px 10px", fontSize: 11.5 }}
          onClick={() => setShowGuide(true)}
        >
          📲 Cài đặt ứng dụng
        </button>
      )}

      {showGuide && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Hướng dẫn cài đặt ứng dụng"
          style={{ zIndex: 100 }}
        >
          <div
            className="modal-box"
            style={{ maxWidth: 520, display: "flex", flexDirection: "column", gap: 14 }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 17, color: "#1B498E" }}>
                  Cài đặt ứng dụng Kho Xưởng Bình An
                </h3>
                <div style={{ fontSize: 12, color: "#4B5563", marginTop: 3 }}>
                  Thêm biểu tượng vào màn hình chính để thao tác nhanh, không cần mở trình duyệt.
                </div>
              </div>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => setShowGuide(false)}
              >
                Đóng
              </button>
            </div>

            {deferredPrompt && (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  background: "#ecfdf5",
                  border: "1px solid #a7f3d0",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                }}
              >
                <span style={{ fontSize: 12.5, color: "#065f46", fontWeight: 600 }}>
                  Trình duyệt hỗ trợ cài đặt trực tiếp ngay lập tức:
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void handleNativeInstall()}
                >
                  Cài đặt ngay
                </button>
              </div>
            )}

            <div
              style={{
                border: "1px solid #e5e7eb",
                borderRadius: 12,
                padding: 14,
                background: "#F9FAFB",
              }}
            >
              <div style={{ fontWeight: 800, fontSize: 13.5, color: "#111827", marginBottom: 8 }}>
                🍎 iPhone / iPad (Safari)
              </div>
              <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: "#374151", lineHeight: 1.65 }}>
                <li>Mở trang <strong>kho.azariabinhan.vn</strong> bằng trình duyệt <strong>Safari</strong>.</li>
                <li>Nhấn biểu tượng <strong>Chia sẻ</strong> (ô vuông có mũi tên hướng lên ở thanh dưới).</li>
                <li>Cuộn xuống chọn <strong>Thêm vào MH chính</strong> (<em>Add to Home Screen</em>) → nhấn <strong>Thêm</strong>.</li>
              </ol>
            </div>

            <div
              style={{
                border: "1px solid #e5e7eb",
                borderRadius: 12,
                padding: 14,
                background: "#F9FAFB",
              }}
            >
              <div style={{ fontWeight: 800, fontSize: 13.5, color: "#111827", marginBottom: 8 }}>
                🤖 Android (Chrome)
              </div>
              <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: "#374151", lineHeight: 1.65 }}>
                <li>Mở trang <strong>kho.azariabinhan.vn</strong> bằng trình duyệt <strong>Chrome</strong>.</li>
                <li>Nhấn <strong>Menu 3 chấm (⋮)</strong> ở góc trên bên phải màn hình.</li>
                <li>Chọn <strong>Cài đặt ứng dụng</strong> (hoặc <em>Thêm vào màn hình chính</em>) → xác nhận <strong>Cài đặt</strong>.</li>
              </ol>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setShowGuide(false)}
              >
                Đã hiểu
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
