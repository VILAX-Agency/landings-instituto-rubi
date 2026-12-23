-- Envío de leads al CRM River (webhooks), con estado independiente del email.
-- Aplicar primero en el proyecto de DESARROLLO; en producción solo con aprobación
-- y ANTES de definir RIVER_WEBHOOKS en Vercel.
--
-- river_status NULL = no corresponde enviarlo (leads anteriores a la integración
-- o landings sin webhook). Los leads antiguos no se envían a River.

alter table public.leads
  add column river_status      text check (river_status in ('pending', 'sent', 'failed')),
  add column river_attempts    integer not null default 0 check (river_attempts >= 0),
  add column river_claimed_at  timestamptz,
  add column river_sent_at     timestamptz,
  add column river_error       text check (char_length(river_error) <= 500);

comment on column public.leads.river_status is
  'Estado del envío al CRM River. NULL = no se envía.';

create index leads_river_idx on public.leads (river_status, created_at)
  where river_status in ('pending', 'failed');

-- Misma reclamación atómica que claim_retryable_notifications (0001).
create or replace function public.claim_retryable_river(max_rows integer default 10)
returns setof public.leads
language sql
security invoker
set search_path = ''
as $$
  update public.leads
     set river_claimed_at = now(),
         river_attempts   = river_attempts + 1
   where id in (
     select id
       from public.leads
      where river_status in ('pending', 'failed')
        and river_attempts < 5
        and (river_claimed_at is null
             or river_claimed_at < now() - interval '15 minutes')
      order by created_at
      limit greatest(1, least(max_rows, 100))
      for update skip locked
   )
  returning *;
$$;

revoke all on function public.claim_retryable_river(integer) from public, anon, authenticated;
grant execute on function public.claim_retryable_river(integer) to service_role;
