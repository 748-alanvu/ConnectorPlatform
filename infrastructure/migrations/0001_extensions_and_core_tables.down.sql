-- Rollback Migration 0001: Drop Core Canonical Entities in reverse dependency order

DROP TABLE IF EXISTS leads;
DROP TABLE IF EXISTS attachments;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS conversations;
DROP TABLE IF EXISTS channel_identities;
DROP TABLE IF EXISTS contacts;
DROP TABLE IF EXISTS connection_credentials;
DROP TABLE IF EXISTS connections;
DROP TABLE IF EXISTS tenant_api_keys;
DROP TABLE IF EXISTS tenants;
