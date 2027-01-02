import React from "react";
import { RouteLoadingShell, TableSkeleton } from "@/components/TableSkeleton";

export default function DisposalLoading() {
  return (
    <RouteLoadingShell>
      <TableSkeleton
        title="Khu chờ hủy & Báo cáo xuất hủy"
        columns={9}
        rows={6}
        showHeader
        showToolbar
      />
    </RouteLoadingShell>
  );
}
