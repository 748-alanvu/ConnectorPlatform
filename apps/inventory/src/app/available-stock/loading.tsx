import React from "react";
import { RouteLoadingShell, TableSkeleton } from "@/components/TableSkeleton";

export default function AvailableStockLoading() {
  return (
    <RouteLoadingShell>
      <TableSkeleton
        title="Tồn khả dụng"
        columns={12}
        rows={8}
        showHeader
        showToolbar
      />
    </RouteLoadingShell>
  );
}
