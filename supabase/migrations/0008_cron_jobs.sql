-- Schedules the internal cron sweeps from inside Postgres (Supabase) using
-- pg_cron + pg_net, calling the deployed API hourly with the CRON_SECRET as a
-- Bearer token (matches the requireCronSecret middleware, which accepts both
-- Authorization: Bearer and x-cron-secret).
--
-- SECURITY: never hard-code the API URL or CRON_SECRET here. Store them once in
-- Supabase Vault, then the jobs read them at run time:
--   select vault.create_secret('https://your-api.example.com', 'shield_api_url');
--   select vault.create_secret('<CRON_SECRET>',               'shield_cron_secret');
-- (Re-run create_secret / update via vault.update_secret when they change.)

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Idempotent: drop prior definitions so re-running this migration re-schedules
-- cleanly instead of erroring on an existing job name.
select cron.unschedule('retry-failed-scans-job')
where exists (select 1 from cron.job where jobname = 'retry-failed-scans-job');

select cron.unschedule('subscription-lifecycle-sweep-job')
where exists (
  select 1 from cron.job where jobname = 'subscription-lifecycle-sweep-job'
);

-- Retries historical scans that never completed — hourly.
select cron.schedule(
  'retry-failed-scans-job',
  '0 * * * *',
  $$
  select net.http_get(
    url := (
      select decrypted_secret from vault.decrypted_secrets
      where name = 'shield_api_url'
    ) || '/internal/cron/retry-scans',
    headers := jsonb_build_object(
      'Authorization',
      'Bearer ' || (
        select decrypted_secret from vault.decrypted_secrets
        where name = 'shield_cron_secret'
      )
    )
  );
  $$
);

-- Advances trial -> grace -> paused and notifies admins — hourly.
select cron.schedule(
  'subscription-lifecycle-sweep-job',
  '0 * * * *',
  $$
  select net.http_get(
    url := (
      select decrypted_secret from vault.decrypted_secrets
      where name = 'shield_api_url'
    ) || '/internal/cron/subscription-sweep',
    headers := jsonb_build_object(
      'Authorization',
      'Bearer ' || (
        select decrypted_secret from vault.decrypted_secrets
        where name = 'shield_cron_secret'
      )
    )
  );
  $$
);
