-- ─────────────────────────────────────────────────────────────────────────────
-- add-role-expert.sql — NG-61 (Uzman rolü, S1)
--
-- Purpose: the specification's Uzman (expert) becomes a code role. Additive: one enum value.
-- No column, default or policy changes; Membership, Invitation and ApprovalRequest keep their
-- existing rows and defaults.
-- Idempotent: ADD VALUE IF NOT EXISTS. (A value added here cannot be used in the same
-- transaction; nothing in this file uses it.)
-- Order: this file runs before the code that writes EXPERT is deployed (an old database would
-- refuse the value the new code writes).
-- Rollback: add-role-expert.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'EXPERT';
