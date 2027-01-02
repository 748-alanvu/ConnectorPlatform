"use client";

import React from "react";
import type { InventoryDocumentRecord, OrderRecord } from "@connector-platform/inventory";
import { formatDocStatusBadge } from "@/lib/ui-labels";
import type { ToastVariant } from "../ToastMessageBox";

export type SlipPreviewState =
  | { kind: "PROVISIONAL"; order: OrderRecord; fileBase: string }
  | { kind: "INBOUND" | "OUTBOUND"; doc: InventoryDocumentRecord; fileBase: string };

function fmtMoney(v: number | undefined | null, lang: "vi" | "en"): string {
  if (typeof v !== "number") return "";
  return v.toLocaleString(lang === "vi" ? "vi-VN" : "en-US") + (lang === "vi" ? " đ" : " VND");
}

export interface SlipPreviewModalProps {
  slipPreview: SlipPreviewState;
  onClose: () => void;
  onToast: (msg: string, variant?: ToastVariant) => void;
}

export default function SlipPreviewModal({ slipPreview, onClose, onToast }: SlipPreviewModalProps) {
  const downloadSlipZaloPng = () => {
    const canvas = document.createElement("canvas");
    canvas.width = 1080;
    canvas.height = 720;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#7A1C24";
    ctx.lineWidth = 6;
    ctx.strokeRect(24, 24, canvas.width - 48, canvas.height - 48);
    ctx.fillStyle = "#7A1C24";
    ctx.font = "bold 32px 'Be Vietnam Pro', Inter, sans-serif";
    const title =
      slipPreview.kind === "PROVISIONAL"
        ? "PHIẾU TẠM TÍNH — KHO XƯỞNG BÌNH AN"
        : slipPreview.kind === "INBOUND"
          ? "PHIẾU NHẬP KHO — KHO XƯỞNG BÌNH AN"
          : "PHIẾU XUẤT KHO — KHO XƯỞNG BÌNH AN";
    ctx.fillText(title, 56, 92);
    ctx.font = "600 22px 'Be Vietnam Pro', Inter, sans-serif";
    ctx.fillStyle = "#1B498E";
    const code = slipPreview.kind === "PROVISIONAL" ? slipPreview.order.order_no : slipPreview.doc.document_no;
    ctx.fillText(`Số phiếu: ${code}  |  File: ${slipPreview.fileBase}.png`, 56, 138);
    const link = document.createElement("a");
    link.download = `${slipPreview.fileBase}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
    onToast(`Đã tải ảnh Zalo: ${slipPreview.fileBase}.png`, "success");
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-box" style={{ maxWidth: 860, background: "#f1f5f9", display: "flex", flexDirection: "column", gap: 14 }}>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10, background: "#fff", padding: 12, borderRadius: 12 }}>
          <div>
            <div style={{ fontWeight: 700 }}>
              {slipPreview.kind === "PROVISIONAL"
                ? "Phiếu Tạm Tính — Kho Xưởng Bình An"
                : `Xem trước ${slipPreview.kind === "INBOUND" ? "Phiếu Nhập" : "Phiếu Xuất"} — Kho Xưởng Bình An`}
            </div>
            <div style={{ fontSize: 12, fontFamily: "monospace", color: "#1d4ed8" }}>
              {slipPreview.fileBase}.png | {slipPreview.fileBase}.pdf
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-dark btn-sm" onClick={() => window.print()}>In / Lưu PDF</button>
            <button className="btn btn-blue btn-sm" onClick={downloadSlipZaloPng}>Tải ảnh Zalo (PNG)</button>
            <button className="btn btn-outline btn-sm" onClick={onClose}>Đóng</button>
          </div>
        </div>

        <div id="printableSlip" className="slip-paper">
          {slipPreview.kind === "PROVISIONAL" ? (
            <>
              <div style={{ textAlign: "center", borderBottom: "2px solid #7A1C24", paddingBottom: 10, marginBottom: 12 }}>
                <img src="/logo-binhan.png" alt="Kho Xưởng Bình An" style={{ width: 48, height: 48, objectFit: "contain", margin: "0 auto 6px", display: "block" }} />
                <div style={{ fontWeight: 800, fontSize: 15, color: "#7A1C24" }}>KHO XƯỞNG BÌNH AN — CÔNG TY TNHH SX KD XNK BÌNH AN</div>
                <div style={{ fontSize: 12, color: "#4B5563" }}>199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM • Hotline: 0913.118.135 - 0912.581.838 - 0916.249.696</div>
                <div style={{ fontSize: 22, fontWeight: 800, marginTop: 6, color: "#111827" }}>PHIẾU TẠM TÍNH</div>
                <div style={{ fontSize: 13 }}>Ngày {slipPreview.order.order_date} • Số: {slipPreview.order.order_no}</div>
              </div>
              <div style={{ fontSize: 13.5, lineHeight: 1.6 }}>
                <div><strong>Khách hàng:</strong> {slipPreview.order.customer_name} — <strong>ĐT:</strong> {slipPreview.order.customer_phone}</div>
                <div><strong>Địa chỉ:</strong> {slipPreview.order.delivery_address}</div>
                <div><strong>Nhân viên phụ trách:</strong> {slipPreview.order.salesperson_name}</div>
                <div><strong>Thanh toán theo TK:</strong> {slipPreview.order.bank_account_info}</div>
              </div>
              <table className="slip-table">
                <thead>
                  <tr>
                    <th>Mã hàng</th><th>Tên hàng</th><th>ĐVT</th><th>Quy cách</th><th style={{ textAlign: "right" }}>Số lượng</th><th style={{ textAlign: "right" }}>Đơn giá</th><th style={{ textAlign: "right" }}>Thành tiền</th>
                  </tr>
                </thead>
                <tbody>
                  {slipPreview.order.items.map((it) => (
                    <tr key={it.id}>
                      <td style={{ fontWeight: 700 }}>{it.sku_code}</td>
                      <td>{it.product_name}</td>
                      <td>{it.unit}</td>
                      <td>{it.pack_spec}</td>
                      <td style={{ textAlign: "right", fontWeight: 700 }}>{it.qty}</td>
                      <td style={{ textAlign: "right" }}>{it.unit_price.toLocaleString("vi-VN")}</td>
                      <td style={{ textAlign: "right", fontWeight: 700 }}>{it.total_price.toLocaleString("vi-VN")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 12, fontSize: 14 }}>
                <span>CK: <strong>{slipPreview.order.discount_pct.toFixed(2)}%</strong> • GTGT: <strong>{slipPreview.order.vat_pct.toFixed(2)}%</strong></span>
                <span style={{ fontSize: 16, fontWeight: 800 }}>Tổng cộng: {fmtMoney(slipPreview.order.total_amount, "vi")}</span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", textAlign: "center", marginTop: 28, fontWeight: 600 }}>
                <div>Người giao hàng<div style={{ fontWeight: 400, fontSize: 12, color: "#64748b" }}>(Ký, họ tên)</div></div>
                <div>Người nhận hàng<div style={{ fontWeight: 400, fontSize: 12, color: "#64748b" }}>(Ký, họ tên)</div></div>
                <div>Kế toán<div style={{ fontWeight: 400, fontSize: 12, color: "#64748b" }}>(Ký, họ tên)</div></div>
              </div>
            </>
          ) : (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "2px solid #7A1C24", paddingBottom: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <img src="/logo-binhan.png" alt="Kho Xưởng Bình An" style={{ width: 44, height: 44, objectFit: "contain" }} />
                  <div>
                    <div style={{ fontSize: 19, fontWeight: 800, color: "#7A1C24" }}>
                      {slipPreview.kind === "INBOUND" ? "PHIẾU NHẬP KHO" : slipPreview.doc.is_disposal ? "PHIẾU XUẤT HỦY VẢI LẺ" : "PHIẾU XUẤT KHO"} — KHO XƯỞNG BÌNH AN
                    </div>
                    <div>Số phiếu: {slipPreview.doc.document_no} • Ngày: {slipPreview.doc.doc_date}</div>
                  </div>
                </div>
                <div style={{ fontWeight: 800 }}>{formatDocStatusBadge(slipPreview.doc.doc_status).label}</div>
              </div>
              <table className="slip-table">
                <thead><tr><th>Mã SP</th><th>Tên & Màu</th><th>Quy cách</th><th style={{ textAlign: "right" }}>SL</th><th>ĐVT</th></tr></thead>
                <tbody>
                  {slipPreview.doc.items.map((it) => (
                    <tr key={it.id}>
                      <td style={{ fontWeight: 700 }}>{it.sku_code}</td>
                      <td>{it.product_name} ({it.color_name})</td>
                      <td>{it.pack_spec}</td>
                      <td style={{ textAlign: "right", fontWeight: 800 }}>{it.qty}</td>
                      <td>{it.unit}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
