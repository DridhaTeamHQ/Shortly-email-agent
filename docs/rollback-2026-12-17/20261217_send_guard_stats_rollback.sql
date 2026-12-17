-- Rollback for 20261217_send_guard_stats.sql
-- The edge-function code keeps working after this: with send_guard_stats gone it
-- falls back to the old separate counts (now error-checked).
select cron.unschedule('shortly-send-guard-refresh')
  where exists (select 1 from cron.job where jobname = 'shortly-send-guard-refresh');
drop function if exists public.refresh_send_guard_snapshot(int);
drop table if exists public.send_guard_snapshot;
drop function if exists public.send_guard_stats(timestamptz);
alter table public.email_events reset (autovacuum_vacuum_insert_scale_factor);
alter table public.article_deliveries reset (autovacuum_vacuum_insert_scale_factor);
-- Run separately (outside a transaction):
-- drop index concurrently if exists public.email_events_type_received_idx;
-- drop index concurrently if exists public.article_deliveries_created_at_idx;
