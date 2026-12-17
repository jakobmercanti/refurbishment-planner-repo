-- Retire the old offers without changing existing subscriptions, prices or usage.
begin;
alter table public.commercial_plans add column if not exists listed boolean not null default true;
comment on column public.commercial_plans.listed is
  'Visible in the public offer and available to new customers; separate from active legacy entitlements.';
update public.commercial_plans set name='Pro', listed=true where plan_key='studio';
update public.commercial_plans set name='Legacy Starter', listed=false where plan_key='starter';
update public.commercial_plans set name='Legacy Pro', listed=false where plan_key='pro';
update public.commercial_plans set listed=true where plan_key in ('free','climoptix_unlimited');
-- security-definer account/entitlement functions still recognise active legacy records.
drop policy if exists plans_read_active on public.commercial_plans;
create policy plans_read_active on public.commercial_plans
  for select to anon,authenticated using (active and listed);
commit;
