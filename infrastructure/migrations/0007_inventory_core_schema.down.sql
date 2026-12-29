-- Rollback 0007: Drop Binh An Inventory Core Schema

DROP TABLE IF EXISTS cost_recalc_jobs CASCADE;
DROP TABLE IF EXISTS inventory_audit_logs CASCADE;
DROP TABLE IF EXISTS refunds CASCADE;
DROP TABLE IF EXISTS stock_movements CASCADE;
DROP TABLE IF EXISTS order_items CASCADE;
DROP TABLE IF EXISTS orders CASCADE;
DROP TABLE IF EXISTS inventory_document_items CASCADE;
DROP TABLE IF EXISTS inventory_documents CASCADE;
DROP TABLE IF EXISTS stock_balances CASCADE;
DROP TABLE IF EXISTS inventory_rolls CASCADE;
DROP TABLE IF EXISTS unit_conversions CASCADE;
DROP TABLE IF EXISTS products CASCADE;
DROP TABLE IF EXISTS suppliers CASCADE;
DROP TABLE IF EXISTS storage_locations CASCADE;
DROP TABLE IF EXISTS warehouses CASCADE;
DROP TABLE IF EXISTS inventory_users CASCADE;
DROP TABLE IF EXISTS role_permissions CASCADE;
DROP TABLE IF EXISTS permissions CASCADE;
DROP TABLE IF EXISTS roles CASCADE;
DROP TABLE IF EXISTS sys_config CASCADE;

DROP TYPE IF EXISTS inv_user_status;
DROP TYPE IF EXISTS inv_location_type;
DROP TYPE IF EXISTS inv_roll_status;
DROP TYPE IF EXISTS inv_stock_bucket;
DROP TYPE IF EXISTS inv_payment_status;
DROP TYPE IF EXISTS inv_fulfillment_status;
DROP TYPE IF EXISTS inv_order_status;
DROP TYPE IF EXISTS inv_outbound_reason;
DROP TYPE IF EXISTS inv_doc_type;
DROP TYPE IF EXISTS inv_doc_status;
DROP TYPE IF EXISTS inv_product_status;
DROP TYPE IF EXISTS inv_item_type;
