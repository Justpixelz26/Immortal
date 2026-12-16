-- 0003: Agent DNA v2, association records, research tables for the founding agents.
-- NOT APPLIED automatically. Apply after 0001 and 0002 (schema `immortal`).
-- Pattern (same as 0001/0002): tables are private with RLS on and no policies; all access goes
-- through public.immortal_* SECURITY DEFINER functions; every write requires the server secret.

-- ---------------------------------------------------------------- agents: DNA v2 shape
alter table immortal.agents add column if not exists identity_id uuid;
create unique index if not exists agents_identity_uq on immortal.agents (identity_id) where identity_id is not null;
-- v2 names may be up to 60 characters (the frontend's limit).
-- Drop whichever check constraint limits the name length (auto-named in 0001), then add the v2 one.
do $$ declare c record; begin
  for c in select conname from pg_constraint
           where conrelid = 'immortal.agents'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%char_length(name)%'
  loop execute format('alter table immortal.agents drop constraint %I', c.conname); end loop;
end $$;
alter table immortal.agents add constraint agents_name_check check (char_length(name) between 1 and 60);
-- A "new token" agent may be published before its mint exists; it is associated later.
alter table immortal.agents alter column token_mint drop not null;
alter table immortal.agents alter column association drop not null;
do $$ begin
  alter table immortal.agents add constraint agents_token_assoc_ck check ((token_mint is null) = (association is null));
exception when duplicate_object then null; end $$;

create or replace function public.immortal_agent_row(a immortal.agents) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'id', a.id, 'slug', a.slug, 'identityId', a.identity_id, 'name', a.name, 'summary', a.summary,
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
revoke all on function public.immortal_agent_row(immortal.agents) from public, anon, authenticated;

-- ---------------------------------------------------------------- association records
-- {fingerprint, mint, network, kind, wallet, signature, evidence} + the exact signed message, so
-- anyone can re-verify the ed25519 signature. Rows are written only after the server checked the
-- signature and the on-chain evidence (launch transaction or creator check).
create table if not exists immortal.associations (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references immortal.agents(id) on delete cascade,
  agent_slug text not null,
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  mint text not null check (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  network text not null check (network in ('mainnet','devnet')),
  kind text not null check (kind in ('launched','verified_creator','community')),
  wallet text not null check (wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  signature text not null check (signature ~ '^[1-9A-HJ-NP-Za-km-z]{64,90}$'),
  message text not null check (char_length(message) between 1 and 2000),
  evidence jsonb not null default '{"type":"none"}'::jsonb check (jsonb_typeof(evidence) = 'object' and octet_length(evidence::text) <= 1000),
  verified_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (fingerprint, mint, network)
);
create index if not exists associations_agent_idx on immortal.associations (agent_id, created_at desc);
create index if not exists associations_mint_idx on immortal.associations (mint);
alter table immortal.associations enable row level security;

create or replace function public.immortal_association_row(r immortal.associations) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'agentSlug', r.agent_slug, 'fingerprint', r.fingerprint, 'mint', r.mint, 'network', r.network,
    'kind', r.kind, 'wallet', r.wallet, 'signature', r.signature, 'message', r.message, 'evidence', r.evidence,
    'verifiedAt', r.verified_at, 'createdAt', r.created_at)
$$;
revoke all on function public.immortal_association_row(immortal.associations) from public, anon, authenticated;

-- Internal: inserts one association for an agent row (caller has checked the secret).
create or replace function immortal._insert_association(a immortal.agents, p jsonb) returns immortal.associations
language plpgsql security definer set search_path = '' as $$
declare r immortal.associations;
begin
  if p->>'fingerprint' is distinct from a.fingerprint then raise exception 'association fingerprint does not match the agent'; end if;
  if p->>'wallet' is distinct from a.creator_wallet then raise exception 'association wallet is not the agent creator'; end if;
  insert into immortal.associations (agent_id, agent_slug, fingerprint, mint, network, kind, wallet, signature, message, evidence)
  values (a.id, a.slug, p->>'fingerprint', p->>'mint', p->>'network', p->>'kind', p->>'wallet', p->>'signature', p->>'message',
          coalesce(p->'evidence', '{"type":"none"}'::jsonb))
  returning * into r;
  return r;
end $$;
revoke all on function immortal._insert_association(immortal.agents, jsonb) from public, anon, authenticated;

-- Publish: agent (+ the association proven at publish time, when present) in one transaction.
create or replace function public.immortal_insert_agent(p_secret text, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r immortal.agents;
begin
  perform immortal._check(p_secret);
  insert into immortal.agents (slug, identity_id, name, summary, dna_canonical, fingerprint, dna_version, avatar, avatar_mime, avatar_sha256,
    token_mint, token_network, token_name, token_symbol, token_image, association, creator_wallet, launch_signature, treasury_wallet)
  values (p->>'slug', nullif(p->>'identityId','')::uuid, p->>'name', coalesce(p->>'summary',''), p->>'dnaCanonical', p->>'fingerprint', p->>'dnaVersion',
    case when p->>'avatarB64' is null then null else decode(p->>'avatarB64','base64') end, p->>'avatarMime', p->>'avatarSha256',
    p->>'tokenMint', p->>'tokenNetwork', p->>'tokenName', p->>'tokenSymbol', p->>'tokenImage', p->>'association',
    p->>'creatorWallet', p->>'launchSignature', p->>'treasuryWallet')
  returning * into r;
  if jsonb_typeof(p->'associationRecord') = 'object' then
    if (p->'associationRecord'->>'mint') is distinct from r.token_mint or (p->'associationRecord'->>'kind') is distinct from r.association then
      raise exception 'association record does not match the agent token';
    end if;
    perform immortal._insert_association(r, p->'associationRecord');
  end if;
  return public.immortal_agent_row(r);
end $$;

-- Associate a published, unassociated agent with its mint. Returns {association, agent}.
create or replace function public.immortal_insert_association(p_secret text, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a immortal.agents; r immortal.associations;
begin
  perform immortal._check(p_secret);
  select * into a from immortal.agents where slug = p->>'agentSlug' for update;
  if a.id is null then raise exception 'agent % not found', p->>'agentSlug'; end if;
  if a.token_mint is not null then raise exception 'agent is already associated'; end if;
  if (p->>'network') is distinct from a.token_network then raise exception 'association network does not match the agent'; end if;
  r := immortal._insert_association(a, p);
  update immortal.agents set
    token_mint = r.mint, association = r.kind,
    token_name = p->>'tokenName', token_symbol = coalesce(p->>'tokenSymbol', token_symbol), token_image = p->>'tokenImage',
    launch_signature = p->>'launchSignature', updated_at = now()
  where id = a.id returning * into a;
  return jsonb_build_object('association', public.immortal_association_row(r), 'agent', public.immortal_agent_row(a));
end $$;

create or replace function public.immortal_list_associations(p_slug text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(public.immortal_association_row(r) order by r.created_at), '[]'::jsonb)
  from immortal.associations r join immortal.agents a on a.id = r.agent_id
  where a.slug = p_slug and a.published
$$;

create or replace function public.immortal_get_agent_by_fingerprint(p_fingerprint text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select public.immortal_agent_row(a) from immortal.agents a where a.fingerprint = p_fingerprint and a.published
$$;

-- Agents waiting for confirmations (the reverify-pending job). Secret-gated: it is an operations view.
create or replace function public.immortal_list_pending(p_secret text, p_limit int default 25)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
  perform immortal._check(p_secret);
  select coalesce(jsonb_agg(public.immortal_agent_row(a) order by a.updated_at), '[]'::jsonb) into v
  from (select * from immortal.agents a where a.published and a.preservation = 'pending' and a.inscription_id is not null
        order by a.updated_at limit least(greatest(p_limit,1),100)) a;
  return v;
end $$;

-- ---------------------------------------------------------------- research items (Genesis, Oracle, Atlas)
-- Read-only observations from real data sources, each with its source and observation time.
create table if not exists immortal.research_items (
  id bigserial primary key,
  agent text not null check (agent ~ '^[a-z0-9-]{2,48}$'),
  kind text not null check (kind ~ '^[a-z0-9_.:-]{2,64}$'),
  subject text not null check (char_length(subject) between 1 and 200),
  payload jsonb not null default '{}'::jsonb check (octet_length(payload::text) <= 65536),
  source text not null check (char_length(source) between 1 and 200),
  observed_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists research_agent_idx on immortal.research_items (agent, observed_at desc);
create index if not exists research_agent_kind_idx on immortal.research_items (agent, kind, observed_at desc);
create index if not exists research_subject_idx on immortal.research_items (subject);
alter table immortal.research_items enable row level security;

-- Inserts up to 500 items; returns the number written.
create or replace function public.immortal_insert_research(p_secret text, p_items jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform immortal._check(p_secret);
  if jsonb_typeof(p_items) <> 'array' then raise exception 'items must be an array'; end if;
  if jsonb_array_length(p_items) > 500 then raise exception 'at most 500 items per call'; end if;
  insert into immortal.research_items (agent, kind, subject, payload, source, observed_at)
  select i->>'agent', i->>'kind', i->>'subject', coalesce(i->'payload', '{}'::jsonb), i->>'source', (i->>'observedAt')::timestamptz
  from jsonb_array_elements(p_items) i;
  get diagnostics n = row_count;
  return n;
end $$;

-- Public read: recent items for one agent (optionally one kind), newest observation first.
create or replace function public.immortal_list_research(p_agent text, p_kind text default null, p_limit int default 50)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id, 'agent', r.agent, 'kind', r.kind, 'subject', r.subject, 'payload', r.payload,
    'source', r.source, 'observedAt', r.observed_at, 'createdAt', r.created_at) order by r.observed_at desc), '[]'::jsonb)
  from (select * from immortal.research_items r
        where r.agent = p_agent and (p_kind is null or r.kind = p_kind)
        order by r.observed_at desc limit least(greatest(p_limit,1),200)) r
$$;

-- Retention for high-volume kinds (called by a later cron job).
create or replace function public.immortal_prune_research(p_secret text, p_agent text, p_older_than interval)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform immortal._check(p_secret);
  delete from immortal.research_items where agent = p_agent and observed_at < now() - p_older_than;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------- grants
revoke all on function public.immortal_insert_association(text,jsonb), public.immortal_list_associations(text),
  public.immortal_get_agent_by_fingerprint(text), public.immortal_list_pending(text,int),
  public.immortal_insert_research(text,jsonb), public.immortal_list_research(text,text,int),
  public.immortal_prune_research(text,text,interval) from public;
grant execute on function public.immortal_list_associations(text), public.immortal_get_agent_by_fingerprint(text),
  public.immortal_list_research(text,text,int) to anon, authenticated;
grant execute on function public.immortal_insert_association(text,jsonb), public.immortal_list_pending(text,int),
  public.immortal_insert_research(text,jsonb), public.immortal_prune_research(text,text,interval) to anon, authenticated;
