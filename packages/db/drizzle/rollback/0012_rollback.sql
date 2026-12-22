-- Rollback for 0012_p3_dev_git_approvals.sql

DROP TABLE IF EXISTS "git_checkpoints" CASCADE;
DROP TABLE IF EXISTS "human_approval_requests" CASCADE;
