"use client";

import React from "react";
import type { PermissionCode, RoleKey, StaffUser, WarehouseSummary } from "@connector-platform/inventory";

export interface RbacMetadataPayload {
  roles: Array<{ key: RoleKey; labelVi: string; labelEn: string }>;
  permissions: Array<{ code: PermissionCode; group: string; descVi: string; descEn: string }>;
  role_permissions: Record<RoleKey, PermissionCode[]>;
  users: StaffUser[];
  pending_users: StaffUser[];
  warehouses: WarehouseSummary[];
}

export interface PendingDraft {
  role: RoleKey;
  warehouse_id: string;
  note: string;
}

export interface UsersRbacSectionProps {
  role: RoleKey;
  rbacMeta: RbacMetadataPayload | null;
  usersTab: "list" | "matrix";
  roleOptions: ReadonlyArray<{ key: RoleKey; vi: string; en: string }>;
  getPendingDraft: (u: StaffUser) => PendingDraft;
  onChangeUsersTab: (tab: "list" | "matrix") => void;
  onOpenCreateUser: () => void;
  onChangePendingDraft: (userId: string, next: PendingDraft) => void;
  onApprovePendingUser: (u: StaffUser) => void;
  onRejectPendingUser: (u: StaffUser) => void;
  onUpdateUserRole: (userId: string, nextRole: string) => void;
  onToggleUserStatus: (u: StaffUser) => void;
  onToggleRolePermission: (roleKey: RoleKey, roleLabelVi: string, permCode: PermissionCode, granted: boolean) => void;
}

export default function UsersRbacSection({
  role,
  rbacMeta,
  usersTab,
  roleOptions,
  getPendingDraft,
  onChangeUsersTab,
  onOpenCreateUser,
  onChangePendingDraft,
  onApprovePendingUser,
  onRejectPendingUser,
  onUpdateUserRole,
  onToggleUserStatus,
  onToggleRolePermission,
}: UsersRbacSectionProps) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {!rbacMeta ? (
        <div className="card">Vai trò <strong>{role}</strong> không có quyền quản trị tài khoản & phân quyền (<code>users.manage</code>).</div>
      ) : (
        <>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 20 }}>Tài khoản & Phân quyền (26 quyền nguyên tử)</h2>
            </div>
            {usersTab === "list" && (
              <button className="btn btn-emerald" onClick={onOpenCreateUser}>+ Thêm nhân sự</button>
            )}
          </div>

          <div style={{ display: "flex", gap: 8 }}>
            <button className={`chip ${usersTab === "list" ? "active" : ""}`} onClick={() => onChangeUsersTab("list")}>Danh sách nhân sự</button>
            <button className={`chip ${usersTab === "matrix" ? "active" : ""}`} onClick={() => onChangeUsersTab("matrix")}>Quyền theo vai trò (26×5)</button>
          </div>

          {usersTab === "list" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {/* PENDING GMAIL APPROVALS */}
              <div className="card" style={{ borderColor: (rbacMeta.pending_users?.length ?? 0) > 0 ? "#fcd34d" : "#e2e8f0", background: (rbacMeta.pending_users?.length ?? 0) > 0 ? "#fffbeb" : "#fff" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: 15.5, color: "#92400e" }}>
                      Tài khoản chờ duyệt ({rbacMeta.pending_users?.length ?? 0})
                    </h3>
                    <p style={{ margin: "2px 0 0", fontSize: 12, color: "#78716c" }}>
                      Nhân sự đăng nhập Gmail cá nhân lần đầu sẽ ở trạng thái <code>PENDING_APPROVAL</code> và bị RLS chặn hoàn toàn dữ liệu kho cho đến khi Admin chọn vai trò & kho mặc định.
                    </p>
                  </div>
                </div>

                {(rbacMeta.pending_users?.length ?? 0) === 0 ? (
                  <div style={{ fontSize: 12.5, color: "#64748b", padding: "8px 0" }}>
                    Hiện không có tài khoản Gmail nào đang chờ phê duyệt.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {rbacMeta.pending_users.map((u) => {
                      const draft = getPendingDraft(u);
                      return (
                        <div
                          key={u.id}
                          style={{
                            background: "#fff",
                            border: "1px solid #fde68a",
                            borderRadius: 10,
                            padding: 12,
                            display: "grid",
                            gridTemplateColumns: "minmax(180px, 1.3fr) minmax(150px, 1fr) minmax(150px, 1fr) minmax(140px, 1fr) auto",
                            gap: 10,
                            alignItems: "center",
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 700, fontSize: 13.5 }}>{u.full_name}</div>
                            <div style={{ fontFamily: "monospace", fontSize: 12, color: "#1d4ed8" }}>{u.email ?? u.account_identifier}</div>
                            <span className="badge badge-amber" style={{ marginTop: 4 }}>Chờ duyệt</span>
                          </div>
                          <div>
                            <label style={{ fontSize: 11, color: "#64748b", display: "block", marginBottom: 3 }}>Chọn vai trò</label>
                            <select
                              className="select"
                              value={draft.role}
                              onChange={(e) =>
                                onChangePendingDraft(u.id, { ...draft, role: e.target.value as RoleKey })
                              }
                            >
                              {(rbacMeta.roles?.length
                                ? rbacMeta.roles.map((r) => ({ key: r.key, vi: r.labelVi }))
                                : roleOptions
                              ).map((r) => (
                                <option key={r.key} value={r.key}>{r.vi}</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label style={{ fontSize: 11, color: "#64748b", display: "block", marginBottom: 3 }}>Kho mặc định</label>
                            <select
                              className="select"
                              value={draft.warehouse_id}
                              onChange={(e) =>
                                onChangePendingDraft(u.id, { ...draft, warehouse_id: e.target.value })
                              }
                            >
                              {(rbacMeta.warehouses ?? []).map((w) => (
                                <option key={w.id} value={w.id}>{w.code} — {w.name}</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label style={{ fontSize: 11, color: "#64748b", display: "block", marginBottom: 3 }}>Ghi chú / Lý do từ chối</label>
                            <input
                              className="input"
                              value={draft.note}
                              onChange={(e) =>
                                onChangePendingDraft(u.id, { ...draft, note: e.target.value })
                              }
                              placeholder="Tùy chọn..."
                            />
                          </div>
                          <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                            <button className="btn btn-emerald btn-sm" onClick={() => onApprovePendingUser(u)}>
                              Duyệt & Cấp quyền
                            </button>
                            <button className="btn btn-danger-outline btn-sm" onClick={() => onRejectPendingUser(u)}>
                              Từ chối
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* ACTIVE / SUSPENDED / REJECTED STAFF TABLE */}
              <div className="card-table">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Họ tên</th>
                        <th>Email / Tài khoản</th>
                        <th>Kho mặc định</th>
                        <th>Vai trò</th>
                        <th>Session Ver</th>
                        <th>Trạng thái</th>
                        <th className="num">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rbacMeta.users
                        .filter((u) => u.status !== "PENDING_APPROVAL")
                        .map((u) => {
                          const whName =
                            rbacMeta.warehouses?.find((w) => w.id === u.default_warehouse_id)?.name ??
                            u.default_warehouse_id ??
                            "—";
                          return (
                            <tr key={u.id}>
                              <td style={{ fontWeight: 600 }}>{u.full_name}</td>
                              <td style={{ fontFamily: "monospace", fontSize: 12.5 }}>{u.email ?? u.account_identifier}</td>
                              <td style={{ fontSize: 12 }}>{whName}</td>
                              <td>
                                {u.role ? (
                                  <select
                                    className="select"
                                    style={{ width: "auto" }}
                                    value={u.role}
                                    onChange={(e) => onUpdateUserRole(u.id, e.target.value)}
                                  >
                                    {roleOptions.map((r) => <option key={r.key} value={r.key}>{r.vi}</option>)}
                                  </select>
                                ) : (
                                  <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 12 }}>Chưa gán</span>
                                )}
                              </td>
                              <td style={{ fontFamily: "monospace" }}>v{u.session_version}</td>
                              <td>
                                <span className={`badge ${u.status === "ACTIVE" ? "badge-emerald" : u.status === "REJECTED" ? "badge-amber" : "badge-rose"}`}>
                                  {u.status === "ACTIVE" ? "Đang hoạt động" : u.status === "REJECTED" ? "Từ chối" : "Tạm khóa"}
                                </span>
                              </td>
                              <td className="num">
                                {u.status === "REJECTED" && !u.role ? (
                                  <button
                                    className="btn btn-emerald btn-sm"
                                    onClick={() => onApprovePendingUser(u)}
                                  >
                                    Duyệt lại
                                  </button>
                                ) : (
                                  <button
                                    className="btn btn-outline btn-sm"
                                    onClick={() => onToggleUserStatus(u)}
                                  >
                                    {u.status === "ACTIVE" ? "Tạm khóa" : "Mở khóa"}
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : (
            <div className="card-table">
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Phân hệ</th>
                      <th>Mã quyền</th>
                      <th>Mô tả</th>
                      {rbacMeta.roles.map((r) => <th key={r.key} style={{ textAlign: "center" }}>{r.labelVi}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {rbacMeta.permissions.map((p) => (
                      <tr key={p.code}>
                        <td style={{ fontWeight: 600 }}>{p.group}</td>
                        <td style={{ fontFamily: "monospace", color: "#1d4ed8" }}>{p.code}</td>
                        <td>{p.descVi}</td>
                        {rbacMeta.roles.map((r) => {
                          const checked = rbacMeta.role_permissions[r.key].includes(p.code);
                          const locked = r.key === "OWNER" && p.code === "users.manage";
                          return (
                            <td key={r.key} style={{ textAlign: "center" }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={locked}
                                onChange={(e) => onToggleRolePermission(r.key, r.labelVi, p.code, e.target.checked)}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
