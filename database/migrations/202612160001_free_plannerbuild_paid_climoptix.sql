-- Public local PlannerBuild is unlimited; paid CFD admission is server-authoritative.
begin;
alter table public.commercial_plans drop constraint if exists commercial_plans_plan_key_check;
alter table public.commercial_plans add constraint commercial_plans_plan_key_check
  check (plan_key in ('free','starter','pro','studio','climoptix_unlimited'));
alter table public.commercial_plans add column if not exists price_on_request boolean not null default false;
-- Zero is a catalogue placeholder, never a checkout price. This plan is quote-only.
insert into public.commercial_plans
  (plan_key,name,monthly_price_pence,storage_limit_bytes,asset_limit,project_limit,included_medium,included_high,price_on_request)
values ('climoptix_unlimited','Climoptix Unlimited',0,107374182400,1000,1000,60,15,true)
on conflict (plan_key) do update set name=excluded.name,price_on_request=true;

create or replace function public.climoptix_entitlement()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select jsonb_build_object('plan',s.plan_key,'status',s.status)
    from public.commercial_subscriptions s join public.commercial_plans p on p.plan_key=s.plan_key and p.active
    where s.user_id=auth.uid() and s.status in ('active','trialing')
      and (s.current_period_end is null or s.current_period_end > now())
      and s.plan_key in ('starter','pro','studio','climoptix_unlimited')
  ),jsonb_build_object('plan','free','status','free'));
$$;
revoke all on function public.climoptix_entitlement() from public,anon;
grant execute on function public.climoptix_entitlement() to authenticated;
comment on function public.climoptix_entitlement() is
  'Current authenticated account only; no caller-provided owner, quota or plan is accepted.';
commit;
