import React from "react";
import { RouteLoadingShell, TableSkeleton } from "@/components/TableSkeleton";

export default function SysAdminLoading() {
  return (
    <RouteLoadingShell>
      <TableSkeleton
        title="Cổng quản trị hệ thống"
        columns={6}
        rows={6}
        showHeader
        showToolbar
      />
    </RouteLoadingShell>
  );
}
