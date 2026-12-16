-- 0002: inference spend is recorded by slug, so non-agent callers ("resurrect") count toward the
-- daily budget; atomic budget reservation (reserve worst case before streaming, settle after);
-- preservation updates clear stale fields on downgrade or replacement.

alter table immortal.inference_log add column if not exists slug text;
alter table immortal.inference_log add column if not exists status text not null default 'settled';
alter table immortal.inference_log alter column agent_id drop not null;
update immortal.inference_log l set slug = a.slug from immortal.agents a where l.agent_id = a.id and l.slug is null;
update immortal.inference_log set slug = 'unknown' where slug is null;
alter table immortal.inference_log alter column slug set not null;
do $$ begin
  alter table immortal.inference_log add constraint inference_status_ck check (status in ('reserved','settled'));
exception when duplicate_object then null; end $$;
create index if not exists inference_slug_idx on immortal.inference_log (slug, created_at desc);
create index if not exists inference_created_idx on immortal.inference_log (created_at desc);

-- Always inserts (agent_id when an agent with that slug exists), and raises if nothing was written.
create or replace function public.immortal_log_inference(p_secret text, p_slug text, p_model text, p_in int, p_out int, p_cost numeric)
returns void language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform immortal._check(p_secret);
  if p_slug is null or p_slug = '' then raise exception 'slug required'; end if;
  insert into immortal.inference_log (agent_id, slug, model, input_tokens, output_tokens, cost_usd, status)
  values ((select a.id from immortal.agents a where a.slug = p_slug), p_slug, p_model, greatest(coalesce(p_in,0),0), greatest(coalesce(p_out,0),0), greatest(coalesce(p_cost,0),0), 'settled');
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'inference was not logged'; end if;
end $$;

-- Reserves the worst-case cost of one call. Serialised by an advisory lock so concurrent requests
-- cannot all pass the budget check. Returns the reservation id, or null when over budget.
create or replace function public.immortal_reserve_inference(p_secret text, p_slug text, p_model text, p_cost numeric, p_budget numeric)
returns bigint language plpgsql security definer set search_path = '' as $$
declare spent numeric; rid bigint;
begin
  perform immortal._check(p_secret);
  if p_slug is null or p_slug = '' then raise exception 'slug required'; end if;
  if p_cost is null or p_cost < 0 or p_budget is null then raise exception 'invalid reservation'; end if;
  perform pg_advisory_xact_lock(hashtext('immortal_inference_budget'));
  select coalesce(sum(cost_usd),0) into spent from immortal.inference_log where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  if spent + p_cost > p_budget then return null; end if;
  insert into immortal.inference_log (agent_id, slug, model, cost_usd, status)
  values ((select a.id from immortal.agents a where a.slug = p_slug), p_slug, p_model, p_cost, 'reserved')
  returning id into rid;
  if rid is null then raise exception 'reservation was not recorded'; end if;
  return rid;
end $$;

-- Replaces a reservation with the real usage. Raises when the reservation does not exist.
create or replace function public.immortal_settle_inference(p_secret text, p_id bigint, p_in int, p_out int, p_cost numeric)
returns void language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform immortal._check(p_secret);
  update immortal.inference_log
     set input_tokens = greatest(coalesce(p_in,0),0), output_tokens = greatest(coalesce(p_out,0),0),
         cost_usd = greatest(coalesce(p_cost,0),0), status = 'settled'
   where id = p_id and status = 'reserved';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'reservation % not found', p_id; end if;
end $$;

-- Sums every row (reserved rows count at their worst case until settled).
create or replace function public.immortal_spend_today(p_secret text)
returns numeric language plpgsql security definer set search_path = '' as $$
declare v numeric;
begin
  perform immortal._check(p_secret);
  select coalesce(sum(cost_usd),0) into v from immortal.inference_log
   where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  return v;
end $$;

create or replace function public.immortal_agent_spend(p_slug text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'messages', count(l.id),
    'costUsd', coalesce(sum(l.cost_usd),0),
    'last30dUsd', coalesce(sum(l.cost_usd) filter (where l.created_at > now() - interval '30 days'),0),
    'since', min(l.created_at))
  from immortal.inference_log l
  where l.slug = p_slug and exists (select 1 from immortal.agents a where a.slug = p_slug and a.published)
$$;

-- Keys present in p are written as given (null clears). Downgrades clear verification fields.
create or replace function public.immortal_set_preservation(p_secret text, p_slug text, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r immortal.agents;
begin
  perform immortal._check(p_secret);
  update immortal.agents set
    btc_network = case when p ? 'btcNetwork' then p->>'btcNetwork' else btc_network end,
    inscription_id = case when p ? 'inscriptionId' then p->>'inscriptionId' else inscription_id end,
    reveal_txid = case when p ? 'revealTxid' then p->>'revealTxid' else reveal_txid end,
    commit_txid = case when p ? 'commitTxid' then p->>'commitTxid' else commit_txid end,
    preservation = coalesce(p->>'preservation', preservation),
    block_height = case when p ? 'blockHeight' then (p->>'blockHeight')::int
                        when p->>'preservation' in ('mismatch','none','pending') then null else block_height end,
    inscribed_at = case when p ? 'inscribedAt' then (p->>'inscribedAt')::timestamptz
                        when p->>'preservation' in ('mismatch','none','pending') then null else inscribed_at end,
    verified_at = case when p->>'preservation' = 'preserved' then now()
                       when p->>'preservation' in ('mismatch','none','pending') then null else verified_at end,
    updated_at = now()
  where slug = p_slug returning * into r;
  if r.id is null then raise exception 'agent % not found', p_slug; end if;
  return public.immortal_agent_row(r);
end $$;

revoke all on function public.immortal_reserve_inference(text,text,text,numeric,numeric) from public;
revoke all on function public.immortal_settle_inference(text,bigint,int,int,numeric) from public;
grant execute on function public.immortal_reserve_inference(text,text,text,numeric,numeric),
  public.immortal_settle_inference(text,bigint,int,int,numeric) to anon, authenticated;
