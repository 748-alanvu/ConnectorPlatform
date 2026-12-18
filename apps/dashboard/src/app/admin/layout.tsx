"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";

const NAV_ITEMS = [
  { href: "/admin/dashboard", label: "1. Dashboard" },
  { href: "/admin/connections", label: "2. Connections" },
  { href: "/admin/capabilities", label: "3. Provider Capabilities" },
  { href: "/admin/events", label: "4. Event Explorer" },
  { href: "/admin/playground", label: "5. API Playground" },
  { href: "/admin/webhook-tester", label: "6. Webhook Tester" },
  { href: "/admin/logs", label: "7. Logs" },
  { href: "/admin/dlq", label: "8. Queue & DLQ" },
  { href: "/admin/settings", label: "9. Developer Settings" },
] as const;

export default function AdminConsoleLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();

  if (pathname === "/admin/login") {
    return <>{children}</>;
  }

  async function handleLogout() {
    await fetch("/api/admin/logout", { method: "POST" });
    router.push("/admin/login");
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div style={{ fontWeight: 700, fontSize: 15, padding: "4px 12px 12px" }}>
          Connector Console v2.0
          <div style={{ fontSize: 11, color: "var(--muted)", fontWeight: 400 }}>
            Dev/Ops Portal (No CRM)
          </div>
        </div>
        {NAV_ITEMS.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            className="nav-link"
            style={
              pathname === item.href
                ? { background: "var(--panel-alt)", color: "var(--accent)", fontWeight: 600 }
                : undefined
            }
          >
            {item.label}
          </Link>
        ))}
        <div style={{ marginTop: "auto", paddingTop: 16 }}>
          <button
            className="btn btn-secondary"
            style={{ width: "100%" }}
            type="button"
            onClick={handleLogout}
          >
            Sign Out
          </button>
        </div>
      </aside>
      <main className="main">{children}</main>
    </div>
  );
}
