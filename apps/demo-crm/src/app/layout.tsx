import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Demo CRM Consumer — Connector Platform V2.0",
  description:
    "Independent Demo CRM app consuming Connector Platform canonical webhooks (HMAC-SHA256), sending outbound replies, and submitting human-confirmed MANUAL_CAPTURE leads.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
