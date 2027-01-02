import React from "react";
import { RouteLoadingShell, TableSkeleton } from "@/components/TableSkeleton";

export default function NotificationsLoading() {
  return (
    <RouteLoadingShell>
      <TableSkeleton
        title="Thông báo"
        columns={4}
        rows={6}
        showHeader
        showToolbar={false}
      />
    </RouteLoadingShell>
  );
}
