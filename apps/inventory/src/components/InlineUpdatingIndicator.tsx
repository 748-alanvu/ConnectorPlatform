import React from "react";

export function InlineUpdatingIndicator({
  label = "Đang cập nhật...",
}: {
  label?: string;
}) {
  return (
    <span className="inline-updating-status" role="status" aria-live="polite">
      <span className="inline-updating-spinner" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
