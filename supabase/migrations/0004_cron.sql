-- 0004: scheduled jobs for the founding agents. NOT APPLIED automatically: review, then apply after 0003.
--
-- Supabase pg_cron + pg_net POST https://immortal-archive.vercel.app/api/cron/<job> with
-- `Authorization: Bearer <secret>`. The secret is read at run time from Supabase Vault
-- (secret name `immortal_cron_secret`, the same value as the CRON_SECRET Vercel env var); it is never
-- stored in this file, in cron.job, or in a table. Create it once, outside migrations:
--   select vault.create_secret('<CRON_SECRET value>', 'immortal_cron_secret', 'IMMORTAL cron bearer token');
-- Rotate with vault.update_secret(<id>, '<new value>') and update CRON_SECRET in Vercel at the same time.
--
-- Schedules: genesis-indexer every minute, oracle-snapshot every 5 minutes,
-- reverify-pending every 10 minutes, prune hourly.
-- Note: Vercel deployment protection must not block /api/cron on the production domain.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Fire-and-forget POST to one allow-listed job. Returns the pg_net request id (null if not sent).
create or replace function immortal.cron_call(p_job text)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v_secret text;
  v_id bigint;
begin
  if p_job not in ('genesis-indexer', 'oracle-snapshot', 'reverify-pending', 'prune') then
    raise exception 'unknown immortal cron job %', p_job;
  end if;
  select ds.decrypted_secret into v_secret
  from vault.decrypted_secrets ds
  where ds.name = 'immortal_cron_secret'
  limit 1;
  if v_secret is null or length(v_secret) < 24 then
    raise warning 'immortal cron: Vault secret immortal_cron_secret is missing or too short; % not called', p_job;
    return null;
  end if;
  select net.http_post(
    url := 'https://immortal-archive.vercel.app/api/cron/' || p_job,
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_secret, 'Content-Type', 'application/json'),
    body := jsonb_build_object('job', p_job),
    timeout_milliseconds := 30000
  ) into v_id;
  return v_id;
end $$;

revoke all on function immortal.cron_call(text) from public;
do $$ begin
  revoke all on function immortal.cron_call(text) from anon, authenticated;
exception when undefined_object then null; end $$;

-- Idempotent (re)scheduling.
do $$
declare j text;
begin
  foreach j in array array['immortal-genesis-indexer', 'immortal-oracle-snapshot', 'immortal-reverify-pending', 'immortal-prune'] loop
    if exists (select 1 from cron.job where jobname = j) then
      perform cron.unschedule(j);
    end if;
  end loop;
end $$;

select cron.schedule('immortal-genesis-indexer', '* * * * *', $$select immortal.cron_call('genesis-indexer')$$);
select cron.schedule('immortal-oracle-snapshot', '*/5 * * * *', $$select immortal.cron_call('oracle-snapshot')$$);
select cron.schedule('immortal-reverify-pending', '*/10 * * * *', $$select immortal.cron_call('reverify-pending')$$);
select cron.schedule('immortal-prune', '17 * * * *', $$select immortal.cron_call('prune')$$);

-- pg_net expires its own response rows (pg_net.ttl, default 6 hours); this shared project needs no extra cleanup job.
