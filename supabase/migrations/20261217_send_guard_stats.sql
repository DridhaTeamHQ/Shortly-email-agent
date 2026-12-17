-- 20261217_send_guard_stats.sql
--
-- WHY: the 9:00 IST newsletter plan was blocked on 11, 14, 16 and 17 Dec 2026.
-- The bounce guard (_shared/send-guard.ts checkBounceRate) asked PostgREST four
-- separate count questions on email_events (700 MB) plus one on
-- article_deliveries (113 MB, no created_at index). When those rows were not
-- in memory the counts ran past the API's 8 s statement_timeout, were
-- cancelled, came back as "0", and the guard read that as "sent but no
-- feedback" -> 409 -> nobody queued for the day.
--
-- FIX (this file):
--   1. send_guard_stats(p_since): all five numbers in ONE database call.
--   2. Indexes so the counts no longer walk the big table rows.
--   3. send_guard_snapshot + refresh every 15 min by pg_cron (runs inside the
--      database, so the 8 s API limit does not apply). The 08:45 IST run
--      is the "check before 9" -- the guard falls back to it if the live
--      call still fails.
--
-- The safety rules themselves (2% hard bounce, 0.08% complaints, blind check)
-- are NOT changed; they stay in send-guard.ts.
--
-- NOTE: the two CREATE INDEX statements are written CONCURRENTLY so they do not
-- block the email-events webhook while building. CONCURRENTLY cannot run inside
-- a transaction: run them first, one at a time (execute_sql), then the rest.

-- 1) Indexes ---------------------------------------------------------------
create index concurrently if not exists email_events_type_received_idx
  on public.email_events (event_type, received_at desc);

create index concurrently if not exists article_deliveries_created_at_idx
  on public.article_deliveries (created_at desc);

-- Keep the visibility map fresh on this insert-only table so counts stay
-- index-only (no table reads). Default insert scale factor is 0.2 (= ~70k rows).
alter table public.email_events set (autovacuum_vacuum_insert_scale_factor = 0.02);
alter table public.article_deliveries set (autovacuum_vacuum_insert_scale_factor = 0.02);
-- After building the indexes, run once (outside a transaction):
--   vacuum (analyze) public.email_events;  vacuum (analyze) public.article_deliveries;

-- 2) One call for all the guard's numbers -----------------------------------
create or replace function public.send_guard_stats(p_since timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'delivered', (select count(*) from email_events
                   where event_type = 'delivery' and received_at >= p_since),
    -- Hard bounces only, minus sends SES blocked itself (never reached a mailbox).
    'bounced', (select count(*) from email_events
                 where event_type = 'bounce' and received_at >= p_since
                   and bounce_type = 'Permanent'
                   and (bounce_sub is null or bounce_sub not in
                        ('EmailValidationSuppressed','OnAccountSuppressionList','Suppressed'))),
    'complained', (select count(*) from email_events
                    where event_type = 'complaint' and received_at >= p_since),
    'blocked_by_ses', (select count(*) from email_events
                        where event_type = 'bounce' and received_at >= p_since
                          and bounce_sub in
                              ('EmailValidationSuppressed','OnAccountSuppressionList','Suppressed')),
    'recent_sends', (select count(*) from article_deliveries where created_at >= p_since),
    'since', p_since,
    'computed_at', now()
  );
$$;

revoke all on function public.send_guard_stats(timestamptz) from public, anon, authenticated;
grant execute on function public.send_guard_stats(timestamptz) to service_role;

-- 3) Snapshot computed before 9:00 (and every 15 min) -----------------------
create table if not exists public.send_guard_snapshot (
  id          int primary key default 1 check (id = 1),
  window_days int not null,
  stats       jsonb not null,
  computed_at timestamptz not null default now()
);
alter table public.send_guard_snapshot enable row level security;
-- No policies: only service_role (edge functions) and postgres (cron) read it.
revoke all on table public.send_guard_snapshot from anon, authenticated;

create or replace function public.refresh_send_guard_snapshot(p_window_days int default 7)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v jsonb;
begin
  v := public.send_guard_stats(now() - make_interval(days => p_window_days));
  insert into public.send_guard_snapshot (id, window_days, stats, computed_at)
  values (1, p_window_days, v, now())
  on conflict (id) do update
    set window_days = excluded.window_days,
        stats       = excluded.stats,
        computed_at = excluded.computed_at;
  return v;
end;
$$;

revoke all on function public.refresh_send_guard_snapshot(int) from public, anon, authenticated;
grant execute on function public.refresh_send_guard_snapshot(int) to service_role;

-- Every 15 min. :15/:30/:45 past 03 UTC = 08:45 / 09:00 / 09:15 IST, so a fresh
-- answer is always ready for the 09:00 plan and the 09:02-11:29 drain.
select cron.unschedule('shortly-send-guard-refresh')
  where exists (select 1 from cron.job where jobname = 'shortly-send-guard-refresh');
select cron.schedule('shortly-send-guard-refresh', '*/15 * * * *',
  $$select public.refresh_send_guard_snapshot(7)$$);

-- Fill it once now.
select public.refresh_send_guard_snapshot(7);
