import React from "react";
import { RouteLoadingShell, TableSkeleton } from "@/components/TableSkeleton";

export default function PwaMobileLoading() {
  return (
    <RouteLoadingShell mobile>
      <TableSkeleton
        title="Kho Xưởng Bình An"
        variant="mobile-cards"
        rows={5}
        showHeader
        showToolbar
      />
    </RouteLoadingShell>
  );
}
