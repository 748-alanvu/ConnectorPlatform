import React from "react";
import { RouteLoadingShell, TableSkeleton } from "@/components/TableSkeleton";

export default function RootInventoryLoading() {
  return (
    <RouteLoadingShell>
      <TableSkeleton
        title="Nhập – Xuất – Tồn"
        columns={13}
        rows={8}
        showHeader
        showToolbar
      />
    </RouteLoadingShell>
  );
}
