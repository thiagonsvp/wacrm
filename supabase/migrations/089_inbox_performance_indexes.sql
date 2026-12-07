-- 089_inbox_performance_indexes.sql
--
-- Inbox slowness (2026-12-07). pg_stat_statements showed:
--   * conversation list (conversations + contact + tags, newest first):
--     2.8 s mean, 7.9 s max — at the 8 s statement_timeout for
--     `authenticated`, so the list sometimes never loaded. The client now
--     filters by account_id; this index serves that filter + ORDER BY.
--   * contacts dedupe fallback `phone LIKE '%<last 8 digits>'`: 407 ms
--     mean over 17k calls. A btree cannot serve a leading wildcard; a
--     trigram index can.

CREATE INDEX IF NOT EXISTS idx_conversations_account_last_message
  ON public.conversations (account_id, last_message_at DESC NULLS LAST);

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

CREATE INDEX IF NOT EXISTS idx_contacts_phone_trgm
  ON public.contacts USING gin (phone extensions.gin_trgm_ops);
