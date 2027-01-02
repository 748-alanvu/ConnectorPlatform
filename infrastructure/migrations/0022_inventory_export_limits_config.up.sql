-- Migration 0022: Configurable Export Limits in sys_config (export_max_days, export_max_rows_csv, export_max_rows_xlsx)
-- Scoped strictly to Kho Xưởng Bình An module; idempotent per tenant.

INSERT INTO sys_config (tenant_id, config_key, config_value, description, updated_at)
SELECT t.id, cfg.config_key, cfg.config_value, cfg.description, NOW()
FROM tenants t
CROSS JOIN (
  VALUES
    (
      'export_max_days',
      '185',
      'Số ngày tối đa cho mỗi lần xuất báo cáo theo khoảng ngày (Đơn hàng, Phiếu nhập/xuất, NXT, Nhật ký; 1–366 ngày)'
    ),
    (
      'export_max_rows_csv',
      '10000',
      'Số dòng tối đa cho mỗi lần xuất file CSV trực tiếp từ DB (100–50.000 dòng; không tự cắt bớt dữ liệu)'
    ),
    (
      'export_max_rows_xlsx',
      '5000',
      'Số dòng tối đa cho mỗi lần xuất file XLSX trực tiếp từ DB (100–25.000 dòng; không tự cắt bớt dữ liệu)'
    )
) AS cfg(config_key, config_value, description)
ON CONFLICT (tenant_id, config_key) DO NOTHING;
