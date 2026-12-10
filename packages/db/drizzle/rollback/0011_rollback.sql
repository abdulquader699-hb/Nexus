-- Rollback for 0011_p3_companion_foundation.sql

DROP TABLE IF EXISTS "terminal_sessions" CASCADE;
DROP TABLE IF EXISTS "project_local_bindings" CASCADE;
DROP TABLE IF EXISTS "companion_devices" CASCADE;
DROP TABLE IF EXISTS "companion_pairings" CASCADE;
