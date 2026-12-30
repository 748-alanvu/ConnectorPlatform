-- Rollback Migration 0014: Standalone /sysadmin Local Authentication

DROP POLICY IF EXISTS tenant_isolation_inventory_sysadmin_accounts ON inventory_sysadmin_accounts;
DROP TABLE IF EXISTS inventory_sysadmin_accounts CASCADE;
