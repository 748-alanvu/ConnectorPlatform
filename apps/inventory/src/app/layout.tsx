import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Xưởng Kho Bình An — Quản lý Tồn kho & Đơn hàng",
  description:
    "Module Quản lý Tồn kho Xưởng Kho Bình An (Web Admin v9 & PWA Mobile) trên nền tảng connector-platform.",
  manifest: "/manifest.webmanifest",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#1e3a8a",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="vi">
      <body>{children}</body>
    </html>
  );
}
