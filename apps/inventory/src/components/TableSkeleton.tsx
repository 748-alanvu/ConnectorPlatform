import React from "react";

export interface TableSkeletonProps {
  columns?: number;
  rows?: number;
  showToolbar?: boolean;
  showHeader?: boolean;
  title?: string;
  variant?: "table" | "mobile-cards";
}

const COL_WIDTH_PATTERNS = ["72%", "88%", "64%", "92%", "58%", "80%", "68%", "84%"];

export function InlineUpdatingIndicator({
  label = "Đang cập nhật...",
}: {
  label?: string;
}) {
  return (
    <span className="skeleton-inline-status" role="status" aria-live="polite">
      <span className="skeleton-spinner" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export function TableSkeleton({
  columns = 6,
  rows = 6,
  showToolbar = true,
  showHeader = true,
  title,
  variant = "table",
}: TableSkeletonProps) {
  const safeCols = Math.max(1, Math.min(16, Math.floor(columns)));
  const safeRows = Math.max(1, Math.min(20, Math.floor(rows)));

  if (variant === "mobile-cards") {
    return (
      <div
        className="skeleton-mobile-wrap"
        role="status"
        aria-busy="true"
        aria-label={title ? `Đang tải ${title}` : "Đang tải dữ liệu"}
      >
        {showHeader && (
          <div className="skeleton-header-row">
            <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: 1 }}>
              {title ? (
                <div className="skeleton-title-text">{title}</div>
              ) : (
                <div className="animate-pulse skeleton-bar" style={{ width: 170, height: 20 }} />
              )}
              <div className="animate-pulse skeleton-bar-soft" style={{ width: "68%", height: 12 }} />
            </div>
            <div className="animate-pulse skeleton-bar" style={{ width: 76, height: 32, borderRadius: 10 }} />
          </div>
        )}

        {showToolbar && (
          <div className="skeleton-toolbar-card">
            <div className="animate-pulse skeleton-bar-soft" style={{ width: "100%", height: 36, borderRadius: 10 }} />
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {Array.from({ length: safeRows }).map((_, rowIdx) => (
            <div key={rowIdx} className="skeleton-mobile-card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div className="animate-pulse skeleton-bar" style={{ width: "42%", height: 16 }} />
                <div className="animate-pulse skeleton-bar-soft" style={{ width: 72, height: 20, borderRadius: 999 }} />
              </div>
              <div className="animate-pulse skeleton-bar-soft" style={{ width: "84%", height: 13 }} />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div className="animate-pulse skeleton-bar-soft" style={{ width: "36%", height: 12 }} />
                <div className="animate-pulse skeleton-bar" style={{ width: "26%", height: 14 }} />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      className="skeleton-container"
      role="status"
      aria-busy="true"
      aria-label={title ? `Đang tải ${title}` : "Đang tải dữ liệu bảng"}
    >
      {showHeader && (
        <div className="skeleton-header-row">
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {title ? (
              <div className="skeleton-title-text">{title}</div>
            ) : (
              <div className="animate-pulse skeleton-bar" style={{ width: 220, height: 22 }} />
            )}
            <div className="animate-pulse skeleton-bar-soft" style={{ width: 320, maxWidth: "75vw", height: 12 }} />
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <div className="animate-pulse skeleton-bar-soft" style={{ width: 96, height: 34, borderRadius: 8 }} />
            <div className="animate-pulse skeleton-bar" style={{ width: 124, height: 34, borderRadius: 8 }} />
          </div>
        </div>
      )}

      {showToolbar && (
        <div className="skeleton-toolbar-card">
          <div className="skeleton-toolbar-grid">
            <div className="animate-pulse skeleton-bar-soft" style={{ height: 34, borderRadius: 8 }} />
            <div className="animate-pulse skeleton-bar-soft" style={{ height: 34, borderRadius: 8 }} />
            <div className="animate-pulse skeleton-bar-soft" style={{ height: 34, borderRadius: 8 }} />
            <div className="animate-pulse skeleton-bar-soft" style={{ height: 34, borderRadius: 8 }} />
          </div>
        </div>
      )}

      <div className="card-table">
        <div className="table-scroll">
          <table className="data-table skeleton-table" aria-hidden="true">
            <thead>
              <tr>
                {Array.from({ length: safeCols }).map((_, colIdx) => (
                  <th key={colIdx}>
                    <div
                      className="animate-pulse skeleton-bar"
                      style={{
                        width: colIdx === 0 ? "68%" : colIdx === safeCols - 1 ? "56%" : "76%",
                        height: 12,
                        marginLeft: colIdx >= safeCols - 2 ? "auto" : undefined,
                      }}
                    />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: safeRows }).map((_, rowIdx) => (
                <tr key={rowIdx}>
                  {Array.from({ length: safeCols }).map((_, colIdx) => {
                    const width = COL_WIDTH_PATTERNS[(rowIdx + colIdx) % COL_WIDTH_PATTERNS.length];
                    return (
                      <td key={colIdx}>
                        <div
                          className="animate-pulse skeleton-bar-soft"
                          style={{
                            width,
                            height: 13,
                            marginLeft: colIdx >= safeCols - 2 ? "auto" : undefined,
                          }}
                        />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export function RouteLoadingShell({
  children,
  mobile = false,
}: {
  children: React.ReactNode;
  mobile?: boolean;
}) {
  if (mobile) {
    return (
      <div className="pwa-shell" style={{ background: "#FAF8F5" }}>
        <div style={{ padding: "14px 14px 24px", maxWidth: 520, margin: "0 auto", width: "100%" }}>
          {children}
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="top-header">
        <div className="brand-group">
          <div className="animate-pulse skeleton-bar" style={{ width: 40, height: 40, borderRadius: 10 }} />
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="animate-pulse skeleton-bar" style={{ width: 156, height: 15 }} />
            <div className="animate-pulse skeleton-bar-soft" style={{ width: 210, height: 11 }} />
          </div>
        </div>
        <div className="animate-pulse skeleton-bar-soft" style={{ width: 88, height: 30, borderRadius: 8 }} />
      </header>

      <div className="body-layout">
        <aside className="sidebar" aria-hidden="true">
          <div className="sidebar-nav" style={{ gap: 8 }}>
            {Array.from({ length: 8 }).map((_, idx) => (
              <div
                key={idx}
                className="animate-pulse"
                style={{
                  height: 36,
                  borderRadius: 8,
                  background: "rgba(255, 255, 255, 0.14)",
                }}
              />
            ))}
          </div>
        </aside>
        <main className="main-area">{children}</main>
      </div>
    </div>
  );
}
