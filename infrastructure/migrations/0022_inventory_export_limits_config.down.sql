-- Rollback Migration 0022: Remove configurable export limit keys from sys_config

DELETE FROM sys_config
WHERE config_key IN ('export_max_days', 'export_max_rows_csv', 'export_max_rows_xlsx');
