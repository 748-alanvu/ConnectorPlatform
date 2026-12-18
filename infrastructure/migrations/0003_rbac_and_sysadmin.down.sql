-- Rollback Migration 0003: Drop RBAC & SysAdmin Tables

DROP TABLE IF EXISTS user_permission_flags;
DROP TABLE IF EXISTS tenant_users;
DROP TABLE IF EXISTS role_templates;
DROP TABLE IF EXISTS sysadmin_accounts;
