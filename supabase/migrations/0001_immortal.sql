-- IMMORTAL schema. Tables are private; access only through public.immortal_* functions.
-- Write functions require the server secret (its SHA-256 is stored in immortal.config).

create schema if not exists immortal;
revoke all on schema immortal from public, anon, authenticated;

create table if not exists immortal.config (
  key text primary key,
  value text not null
);

create table if not exists immortal.agents (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$'),
  name text not null check (char_length(name) between 1 and 48),
  summary text not null default '' check (char_length(summary) <= 280),
  dna_canonical text not null check (octet_length(dna_canonical) <= 60000),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  dna_version text not null,
  avatar bytea check (octet_length(avatar) <= 120000),
  avatar_mime text check (avatar_mime in ('image/webp','image/png','image/jpeg')),
  avatar_sha256 text,
  -- token association
  token_mint text not null,
  token_network text not null check (token_network in ('mainnet','devnet')),
  token_name text,
  token_symbol text,
  token_image text,
  association text not null check (association in ('launched','verified_creator','community')),
  creator_wallet text not null,
  launch_signature text,
  -- bitcoin preservation (only ever set from verified chain data)
  btc_network text check (btc_network in ('mainnet','signet','testnet4')),
  inscription_id text check (inscription_id ~ '^[0-9a-f]{64}i[0-9]+$'),
  reveal_txid text,
  commit_txid text,
  preservation text not null default 'none' check (preservation in ('none','pending','preserved','mismatch')),
  block_height integer,
  inscribed_at timestamptz,
  verified_at timestamptz,
  -- operations
  treasury_wallet text,
  chat_enabled boolean not null default true,
  published boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists agents_created_idx on immortal.agents (created_at desc);
create index if not exists agents_mint_idx on immortal.agents (token_mint);
create unique index if not exists agents_fp_uq on immortal.agents (fingerprint);

create table if not exists immortal.nonces (
  nonce text primary key,
  wallet text not null,
  purpose text not null,
  expires_at timestamptz not null,
  used boolean not null default false
);

create table if not exists immortal.rate (
  bucket text not null,
  window_start timestamptz not null,
  hits integer not null default 0,
  primary key (bucket, window_start)
);

create table if not exists immortal.inference_log (
  id bigserial primary key,
  agent_id uuid references immortal.agents(id) on delete cascade,
  model text not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cost_usd numeric(12,6) not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists inference_agent_idx on immortal.inference_log (agent_id, created_at desc);

alter table immortal.config enable row level security;
alter table immortal.agents enable row level security;
alter table immortal.nonces enable row level security;
alter table immortal.rate enable row level security;
alter table immortal.inference_log enable row level security;

-- secret check -------------------------------------------------------------
create or replace function immortal._check(p_secret text) returns void
language plpgsql security definer set search_path = '' as $$
declare v text;
begin
  select value into v from immortal.config where key = 'server_secret_sha256';
  if v is null or encode(extensions.digest(coalesce(p_secret,''), 'sha256'), 'hex') <> v then
    raise exception 'forbidden' using errcode = '42501';
  end if;
end $$;
revoke all on function immortal._check(text) from public, anon, authenticated;

-- public read views (via functions) ---------------------------------------
create or replace function public.immortal_agent_row(a immortal.agents) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'id', a.id, 'slug', a.slug, 'name', a.name, 'summary', a.summary,
    'fingerprint', a.fingerprint, 'dnaVersion', a.dna_version,
    'hasAvatar', a.avatar is not null, 'avatarSha256', a.avatar_sha256,
    'tokenMint', a.token_mint, 'tokenNetwork', a.token_network, 'tokenName', a.token_name,
    'tokenSymbol', a.token_symbol, 'tokenImage', a.token_image, 'association', a.association,
    'creatorWallet', a.creator_wallet, 'launchSignature', a.launch_signature,
    'btcNetwork', a.btc_network, 'inscriptionId', a.inscription_id, 'revealTxid', a.reveal_txid,
    'commitTxid', a.commit_txid, 'preservation', a.preservation, 'blockHeight', a.block_height,
    'inscribedAt', a.inscribed_at, 'verifiedAt', a.verified_at, 'treasuryWallet', a.treasury_wallet,
    'chatEnabled', a.chat_enabled, 'createdAt', a.created_at)
$$;

create or replace function public.immortal_list_agents(p_query text default null, p_preservation text default null,
  p_association text default null, p_limit int default 60, p_offset int default 0)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(public.immortal_agent_row(a) order by a.created_at desc), '[]'::jsonb)
  from (select * from immortal.agents a
        where a.published
          and (p_query is null or a.name ilike '%'||p_query||'%' or a.token_symbol ilike '%'||p_query||'%' or a.token_mint = p_query or a.slug ilike '%'||p_query||'%')
          and (p_preservation is null or a.preservation = p_preservation)
          and (p_association is null or a.association = p_association)
        order by a.created_at desc
        limit least(greatest(p_limit,1),100) offset greatest(p_offset,0)) a
$$;

create or replace function public.immortal_get_agent(p_slug text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select public.immortal_agent_row(a) || jsonb_build_object('dnaCanonical', a.dna_canonical)
  from immortal.agents a where a.slug = p_slug and a.published
$$;

create or replace function public.immortal_get_avatar(p_slug text)
returns table (mime text, data_b64 text) language sql stable security definer set search_path = '' as $$
  select a.avatar_mime, encode(a.avatar, 'base64') from immortal.agents a where a.slug = p_slug and a.avatar is not null and a.published
$$;

create or replace function public.immortal_agent_spend(p_slug text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'messages', count(l.id),
    'costUsd', coalesce(sum(l.cost_usd),0),
    'last30dUsd', coalesce(sum(l.cost_usd) filter (where l.created_at > now() - interval '30 days'),0),
    'since', min(l.created_at))
  from immortal.agents a left join immortal.inference_log l on l.agent_id = a.id
  where a.slug = p_slug
$$;

-- server-only writes ---------------------------------------------------------
create or replace function public.immortal_insert_agent(p_secret text, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r immortal.agents;
begin
  perform immortal._check(p_secret);
  insert into immortal.agents (slug, name, summary, dna_canonical, fingerprint, dna_version, avatar, avatar_mime, avatar_sha256,
    token_mint, token_network, token_name, token_symbol, token_image, association, creator_wallet, launch_signature, treasury_wallet)
  values (p->>'slug', p->>'name', coalesce(p->>'summary',''), p->>'dnaCanonical', p->>'fingerprint', p->>'dnaVersion',
    case when p->>'avatarB64' is null then null else decode(p->>'avatarB64','base64') end, p->>'avatarMime', p->>'avatarSha256',
    p->>'tokenMint', p->>'tokenNetwork', p->>'tokenName', p->>'tokenSymbol', p->>'tokenImage', p->>'association',
    p->>'creatorWallet', p->>'launchSignature', p->>'treasuryWallet')
  returning * into r;
  return public.immortal_agent_row(r);
end $$;

create or replace function public.immortal_set_preservation(p_secret text, p_slug text, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r immortal.agents;
begin
  perform immortal._check(p_secret);
  update immortal.agents set
    btc_network = coalesce(p->>'btcNetwork', btc_network),
    inscription_id = coalesce(p->>'inscriptionId', inscription_id),
    reveal_txid = coalesce(p->>'revealTxid', reveal_txid),
    commit_txid = coalesce(p->>'commitTxid', commit_txid),
    preservation = coalesce(p->>'preservation', preservation),
    block_height = coalesce((p->>'blockHeight')::int, block_height),
    inscribed_at = coalesce((p->>'inscribedAt')::timestamptz, inscribed_at),
    verified_at = case when p->>'preservation' = 'preserved' then now() else verified_at end,
    updated_at = now()
  where slug = p_slug returning * into r;
  return public.immortal_agent_row(r);
end $$;

create or replace function public.immortal_issue_nonce(p_secret text, p_nonce text, p_wallet text, p_purpose text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform immortal._check(p_secret);
  delete from immortal.nonces where expires_at < now() - interval '1 hour';
  insert into immortal.nonces (nonce, wallet, purpose, expires_at) values (p_nonce, p_wallet, p_purpose, now() + interval '10 minutes');
end $$;

create or replace function public.immortal_consume_nonce(p_secret text, p_nonce text, p_wallet text, p_purpose text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare ok boolean;
begin
  perform immortal._check(p_secret);
  update immortal.nonces set used = true
   where nonce = p_nonce and wallet = p_wallet and purpose = p_purpose and not used and expires_at > now()
  returning true into ok;
  return coalesce(ok, false);
end $$;

create or replace function public.immortal_rate_hit(p_secret text, p_bucket text, p_window_seconds int, p_limit int)
returns boolean language plpgsql security definer set search_path = '' as $$
declare w timestamptz; n int;
begin
  perform immortal._check(p_secret);
  w := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  insert into immortal.rate (bucket, window_start, hits) values (p_bucket, w, 1)
  on conflict (bucket, window_start) do update set hits = immortal.rate.hits + 1
  returning hits into n;
  if random() < 0.01 then delete from immortal.rate where window_start < now() - interval '2 days'; end if;
  return n <= p_limit;
end $$;

create or replace function public.immortal_log_inference(p_secret text, p_slug text, p_model text, p_in int, p_out int, p_cost numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform immortal._check(p_secret);
  insert into immortal.inference_log (agent_id, model, input_tokens, output_tokens, cost_usd)
  select a.id, p_model, p_in, p_out, p_cost from immortal.agents a where a.slug = p_slug;
end $$;

create or replace function public.immortal_spend_today(p_secret text)
returns numeric language plpgsql security definer set search_path = '' as $$
declare v numeric;
begin
  perform immortal._check(p_secret);
  select coalesce(sum(cost_usd),0) into v from immortal.inference_log where created_at > date_trunc('day', now());
  return v;
end $$;

revoke all on function public.immortal_agent_row(immortal.agents) from public, anon, authenticated;
grant execute on function public.immortal_list_agents(text,text,text,int,int), public.immortal_get_agent(text),
  public.immortal_get_avatar(text), public.immortal_agent_spend(text) to anon, authenticated;
grant execute on function public.immortal_insert_agent(text,jsonb), public.immortal_set_preservation(text,text,jsonb),
  public.immortal_issue_nonce(text,text,text,text), public.immortal_consume_nonce(text,text,text,text),
  public.immortal_rate_hit(text,text,int,int), public.immortal_log_inference(text,text,text,int,int,numeric),
  public.immortal_spend_today(text) to anon, authenticated;
